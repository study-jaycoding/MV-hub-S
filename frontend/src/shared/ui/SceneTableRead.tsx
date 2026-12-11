import { forwardRef, type CSSProperties, type MouseEventHandler, type ReactNode } from "react";
import { tableCellStyle, tableTextStyle, type SceneTable } from "../../lib/sceneTable";

export function TableCellText({ text, hidden = false }: { text: string; hidden?: boolean }) {
  return <div className="scene-table-cell-text" style={hidden ? { visibility: "hidden" } : undefined}>{text + "\u200b"}</div>;
}

export function SceneTableRow({ table, row }: { table: SceneTable; row: number }) {
  return <div className="scene-table-row" role="row" data-last-row={row === table.rows.length - 1} style={{ minHeight: table.rows[row] }}>
    {table.cols.map((_, col) => <div key={col} data-table-col={col} data-last-col={col === table.cols.length - 1}
      className="scene-table-cell" role="cell" aria-selected={false} style={tableTextStyle(tableCellStyle(table, row, col))}>
      <TableCellText text={table.cells[row][col]} />
    </div>)}
  </div>;
}

// 편집 카드와 숨은 측정 칸이 같은 껍데기·칸 글을 쓴다. 읽기에는 저장·입력 효과가 없다.
export const SceneTableRead = forwardRef<HTMLDivElement, {
  table: SceneTable; children?: ReactNode; onClick?: MouseEventHandler<HTMLDivElement>;
}>(function SceneTableRead({ table, children, onClick }, ref) {
  return <div ref={ref} className="scene-tablenode" role="table" aria-label="캔버스 표" onClick={onClick}
    data-inside={table.opts!.inside} data-outline={table.opts!.outline} data-inner-fill={table.opts!.innerFill} data-outer-fill={table.opts!.outerFill}
    style={{ "--table-cols": table.cols.map(width => `${width}px`).join(" ") } as CSSProperties}>
    {children ?? table.rows.map((_, row) => <SceneTableRow key={row} table={table} row={row} />)}
  </div>;
});
