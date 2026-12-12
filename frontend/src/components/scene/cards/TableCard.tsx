import { memo, useLayoutEffect, useMemo, useRef, useState, type MouseEvent } from "react";
import { SceneTableRead, TableCellText } from "../../../shared/ui/SceneTableRead";
import { tableSnapshotSource, type SceneCard } from "../../../lib/scenes";
import { cleanTableText, normalizeTableCard, selectTableCell, tableSelectionCells, tableCellStyle, tableMeasureSig, tableTextStyle, TABLE_CELL, type TableAction, type TableSelection } from "../../../lib/sceneTable";
import { useSceneCardMeasure } from "../../../lib/useSceneCardMeasure";
import type { TableDrag } from "../../../lib/useSceneTableResize";
import { LockIcon } from "../../common/ViewIcons";
import { useT } from "../../../lib/i18n";
import type { SceneObjectToolbarProps } from "../SceneObjectToolbar";

export interface TableGhost { x: number; y: number; rows: number; cols: number; placed: boolean }
// 표 도구 미리보기(Jay 12-10 시안 v5, MV board 와 같음) — 끄는 중 실선, 놓으면 점선 + '한 번 더 누르면 만들기'.
//  카메라가 움직이면 판 위 두 장만 옮긴다(PagePlacementPreview 와 같은 방식 — 카드 렌더를 건드리지 않음).
export function TablePlacementPreview({ ghost, boardRef, cameraSource }: Pick<SceneObjectToolbarProps, "boardRef" | "cameraSource"> & { ghost: TableGhost | null }) {
  const gridRef = useRef<HTMLDivElement>(null), labelRef = useRef<HTMLDivElement>(null), t = useT();
  useLayoutEffect(() => {
    const grid = gridRef.current, label = labelRef.current;
    if (!ghost || !boardRef.current || !grid || !label) return;
    const place = () => {
      const { x, y, z } = cameraSource.getSnapshot();
      grid.style.transform = `translate(${ghost.x * z + x}px, ${ghost.y * z + y}px) scale(${z})`;
      grid.style.setProperty("--z", String(z));
      label.style.transform = `translate(${ghost.x * z + x}px, ${(ghost.y + ghost.rows * TABLE_CELL.h) * z + y + 8}px)`;
    };
    place();
    return cameraSource.subscribe(place);
  }, [ghost, boardRef, cameraSource]);
  if (!ghost) return null;
  return <>
    <div ref={gridRef} className={"scene-table-ghost" + (ghost.placed ? " placed" : "")} aria-hidden="true"
      style={{ gridTemplateColumns: `repeat(${ghost.cols}, ${TABLE_CELL.w}px)`, gridTemplateRows: `repeat(${ghost.rows}, ${TABLE_CELL.h}px)` }}>
      {Array.from({ length: ghost.rows * ghost.cols }, (_, i) => <i key={i} />)}
    </div>
    <div ref={labelRef} className="scene-table-ghost-label">
      {t("{rows}행 × {cols}열").replace("{rows}", String(ghost.rows)).replace("{cols}", String(ghost.cols))}
      {ghost.placed && <small>{t("한 번 더 누르면 만들기 · Esc 취소")}</small>}
    </div>
  </>;
}

export const TableCard = memo(function TableCard({ card, selected, selection, onSelection, onEdit, onDrag, onHeight, flushPending, registerInput }: {
  card: SceneCard; selected: boolean; selection: TableSelection | null;
  onSelection: (value: TableSelection) => void; onEdit: (action: TableAction) => SceneCard | false;
  onDrag: (event: MouseEvent, cardId: string, drag: TableDrag) => void;
  onHeight: (id: string, height: number) => void; flushPending: () => void;
  registerInput: (finish: (() => void) | null) => void;
}) {
  const safe = useMemo(() => normalizeTableCard(card), [card]), table = safe.table;
  const root = useRef<HTMLDivElement>(null), composing = useRef(false), draftRef = useRef("");
  const ownTables = useRef(new WeakSet<NonNullable<SceneCard["table"]>>()), acceptedText = useRef("");
  const [draft, setDraft] = useState("");
  const active = selection?.cardId === card.id ? selection : null;
  const chosenCells = useMemo(() => new Set(tableSelectionCells(active).map(cell => `${cell.row}:${cell.col}`)), [active]);
  const editing = !!active?.editing && !safe.locked && active.row !== undefined && active.col !== undefined;
  const r = active?.row ?? 0, c = active?.col ?? 0;
  const selectedOnly = selected && !safe.locked;
  const measure = () => {
    const el = root.current;
    if (el && !el.parentElement?.hasAttribute("data-table-preview")) onHeight(card.id, el.offsetHeight);
  };
  useSceneCardMeasure(() => root.current, tableMeasureSig(safe) + `:${editing}:${draft}`, measure);
  const finish = () => {
    registerInput(null);
    if (!editing) return;
    composing.current = false;
    if (draftRef.current !== table.cells[r]?.[c]) onEdit({ type: "text", row: r, col: c, text: cleanTableText(draftRef.current) });
    onSelection({ cardId: card.id, row: r, col: c, editing: false });
  };
  const finishRef = useRef(finish); finishRef.current = finish;
  useLayoutEffect(() => { ownTables.current = new WeakSet(); }, [editing, card.id, r, c]);
  useLayoutEffect(() => {
    if (!editing) return;
    // 자기 편집의 옛 객체가 돌아와도 초안을 되감지 않는다. 외부 변경은 글이 같아도 별도 객체다.
    if (card.table && ownTables.current.has(tableSnapshotSource(card.table))) return;
    const text = table.cells[r]?.[c] ?? "";
    if (composing.current && text === acceptedText.current) return;
    acceptedText.current = text; draftRef.current = text; setDraft(text);
  }, [editing, card.id, r, c, card.table, table.cells[r]?.[c]]);
  useLayoutEffect(() => {
    if (!editing) return;
    // 첫/끝 칸에서 Tab으로 제자리에 남아도 종료 손잡이를 다시 건다.
    const close = () => finishRef.current(); registerInput(close);
    return () => registerInput(null);
  });
  useLayoutEffect(() => {
    const outer = root.current?.parentElement;
    if (!outer) return;
    const remeasure = () => measure();
    outer.addEventListener("scene-table-measure", remeasure);
    return () => outer.removeEventListener("scene-table-measure", remeasure);
  });
  const choose = (value: Omit<TableSelection, "cardId">) => { if (!safe.locked) onSelection({ cardId: card.id, ...value }); };
  const change = (value: string) => {
    draftRef.current = value; setDraft(value);
    if (composing.current) return;
    const text = cleanTableText(value);
    const updated = onEdit({ type: "text", row: r, col: c, text });
    if (updated && updated.table) { ownTables.current.add(tableSnapshotSource(updated.table)); acceptedText.current = text; }
    draftRef.current = acceptedText.current; setDraft(draftRef.current);
  };
  const axis = (axis: "row" | "col", index: number, operation: "insert" | "delete") => { finishRef.current(); flushPending(); if (onEdit({ type: "axis", axis, operation, index })) choose({}); };
  return <SceneTableRead ref={root} table={table}
    onClick={event => { if (event.target === event.currentTarget) choose({}); }}>
    {table.rows.map((height, row) => <div className={"scene-table-row" + (selectedOnly && active?.axis === "row" && active.index === row ? " axis-chosen" : "")} role="row" data-last-row={row === table.rows.length - 1} key={row} style={{ minHeight: height }}>
      {table.cols.map((_, col) => {
        const current = editing && r === row && c === col, chosen = selectedOnly && chosenCells.has(`${row}:${col}`);
        const axisChosen = selectedOnly && ((active?.axis === "row" && active.index === row) || (active?.axis === "col" && active.index === col));
        const style = tableTextStyle(tableCellStyle(table, row, col));
        return <div key={col} data-table-col={col} data-last-col={col === table.cols.length - 1} className={"scene-table-cell" + (chosen || current ? " chosen" : "") + (current ? " editing" : "") + (axisChosen ? " axis-chosen" : "")} role="cell" aria-selected={chosen || axisChosen}
          style={style} onMouseDown={event => {
            // 칸의 범위·토글 누름은 판의 체인·카드 선택으로 넘기지 않는다.
            if (event.button === 0 && (event.shiftKey || event.ctrlKey || event.metaKey)) { event.preventDefault(); event.stopPropagation(); }
          }} onClick={event => { event.stopPropagation(); if (!safe.locked) onSelection(selectTableCell(active, card.id, { row, col }, event)); }}
          onDoubleClick={event => { event.stopPropagation(); choose({ row, col, editing: true }); }}>
          <TableCellText text={current ? draft : table.cells[row][col]} hidden={current} />
          {current && !draft && <span className="scene-table-placeholder">Add text</span>}
          {current && <textarea autoFocus className="scene-table-edit" aria-label={`표 ${row + 1}줄 ${col + 1}열 내용`} value={draft} style={style}
            onMouseDown={event => event.stopPropagation()} onClick={event => event.stopPropagation()} onDoubleClick={event => event.stopPropagation()}
            onCompositionStart={() => { composing.current = true; }} onCompositionEnd={event => { composing.current = false; change(event.currentTarget.value); }}
            onChange={event => change(event.currentTarget.value)} onBlur={() => { finishRef.current(); flushPending(); }}
            onKeyDown={event => {
              event.stopPropagation();
              if (event.nativeEvent.isComposing || composing.current) { if (event.key === "Tab") event.preventDefault(); return; }
              if (event.key === "Escape") { event.preventDefault(); event.currentTarget.blur(); }
              if (event.key === "Tab") {
                event.preventDefault(); finishRef.current(); flushPending();
                let index = row * table.cols.length + col + (event.shiftKey ? -1 : 1);
                if (index < 0) index = 0;
                if (index >= table.rows.length * table.cols.length && !onEdit({ type: "axis", axis: "row", operation: "insert", index: table.rows.length })) index--;
                choose({ row: Math.floor(index / table.cols.length), col: index % table.cols.length, editing: true });
              }
            }} />}
        </div>;
      })}
      {selectedOnly && <>
        <button className={"scene-table-grip row" + (active?.axis === "row" && active.index === row ? " on" : "")} aria-label={`${row + 1}줄 잡기`}
          onMouseDown={event => { choose({ axis: "row", index: row }); onDrag(event, card.id, { type: "move-row", index: row }); }} onClick={event => event.stopPropagation()}>⋮⋮</button>
        <button className="scene-table-insert row" aria-label={`${row + 1}줄 앞에 넣기`} onMouseDown={event => { event.preventDefault(); event.stopPropagation(); }} onClick={event => { event.stopPropagation(); axis("row", row, "insert"); }}>＋</button>
        {row < table.rows.length - 1 && <div className="scene-table-line row" aria-label={`${row + 1}줄 높이 조절`} onMouseDown={event => onDrag(event, card.id, { type: "row", index: row })} />}
      </>}
    </div>)}
    {selectedOnly && <>
      {table.cols.map((_, col) => <div key={col} className="scene-table-column-tools" style={{ left: table.cols.slice(0, col).reduce((a, b) => a + b, 0), width: table.cols[col] }}>
        {active?.axis === "col" && active.index === col && <span className="scene-table-axis-outline" />}
        <button className={"scene-table-grip col" + (active?.axis === "col" && active.index === col ? " on" : "")} aria-label={`${col + 1}열 잡기`}
          onMouseDown={event => { choose({ axis: "col", index: col }); onDrag(event, card.id, { type: "move-col", index: col }); }} onClick={event => event.stopPropagation()}>⋮⋮</button>
        <button className="scene-table-insert col" aria-label={`${col + 1}열 앞에 넣기`} onMouseDown={event => { event.preventDefault(); event.stopPropagation(); }} onClick={event => { event.stopPropagation(); axis("col", col, "insert"); }}>＋</button>
        {col < table.cols.length - 1 && <div className="scene-table-line col" aria-label={`${col + 1}열 너비 조절`} onMouseDown={event => onDrag(event, card.id, { type: "col", index: col })} />}
      </div>)}
      <button className="scene-table-add col" aria-label="열 더하기" onMouseDown={event => { event.preventDefault(); event.stopPropagation(); }} onClick={event => { event.stopPropagation(); axis("col", table.cols.length, "insert"); }}>＋</button>
      <button className="scene-table-add row" aria-label="줄 더하기" onMouseDown={event => { event.preventDefault(); event.stopPropagation(); }} onClick={event => { event.stopPropagation(); axis("row", table.rows.length, "insert"); }}>＋</button>
      {["n", "ne", "e", "se", "s", "sw", "w", "nw"].map(edge => <div key={edge} className={`scene-table-resize ${edge}`} aria-label={`표 크기 조절 ${edge}`} onMouseDown={event => onDrag(event, card.id, { type: "whole", edge })} />)}
    </>}
    {safe.locked && <span className="scene-table-lock" aria-label="잠긴 표"><LockIcon locked /></span>}
  </SceneTableRead>;
});
