import { CanvasToolIcon } from "../common/ViewIcons";
import { useLayoutEffect, useRef } from "react";
import { createPortal } from "react-dom";
import { MEMO_COLORS } from "../../lib/sceneMemo";

export type SceneRailTool = "select" | "hand" | "head" | "memo" | "table";
type Props = {
  tool: SceneRailTool;
  memoColor: string;
  onMemoColor: (color: string) => void;
  onTool: (tool: SceneRailTool) => void;
  onUndo: () => void;
  onRedo: () => void;
  onAdd: (anchor: DOMRect) => void;
  onSoon: () => void;
};

export function SceneToolRail({ tool, memoColor, onMemoColor, onTool, onUndo, onRedo, onAdd, onSoon }: Props) {
  const railRef = useRef<HTMLDivElement>(null), memoRef = useRef<HTMLButtonElement>(null);
  const paletteRef = useRef<HTMLDivElement>(null);
  const board = railRef.current?.parentElement;
  useLayoutEffect(() => {
    const palette = paletteRef.current, button = memoRef.current;
    if (tool !== "memo" || !board || !palette || !button) return;
    const place = () => {
      const buttonBox = button.getBoundingClientRect(), boardBox = board.getBoundingClientRect();
      const left = `${buttonBox.right - boardBox.left + 8}px`, top = `${buttonBox.top - boardBox.top}px`;
      if (palette.style.left !== left) palette.style.left = left;
      if (palette.style.top !== top) palette.style.top = top;
    };
    place();
    const observer = new ResizeObserver(place);
    observer.observe(board);
    return () => observer.disconnect();
  }, [tool, board]);
  return <><div ref={railRef} className="scene-tool-rail" role="toolbar" aria-label="캔버스 도구"
    onMouseDown={event => { event.preventDefault(); event.stopPropagation(); }}
    onClick={event => event.stopPropagation()} onDoubleClick={event => event.stopPropagation()}>
    <button title="선택" aria-label="선택" aria-pressed={tool === "select"} className={tool === "select" ? "on" : ""} onClick={() => onTool("select")}><CanvasToolIcon kind="select" /></button>
    <button title="손 — 끌어서 화면 이동" aria-label="손 — 끌어서 화면 이동" aria-pressed={tool === "hand"} className={tool === "hand" ? "on" : ""} onClick={() => onTool("hand")}><CanvasToolIcon kind="hand" /></button>
    <span className="scene-tool-rail-sep" />
    <button title="그리기 — 다음 단계" aria-label="그리기 — 다음 단계" className="has-subtools" onClick={onSoon}><CanvasToolIcon kind="draw" /></button>
    <button ref={memoRef} title="메모 놓기" aria-label="메모 놓기" aria-pressed={tool === "memo"} className={"has-subtools" + (tool === "memo" ? " on" : "")} onClick={() => onTool("memo")}><CanvasToolIcon kind="note" /></button>
    <button title="제목(Head) 놓기" aria-label="제목(Head) 놓기" aria-pressed={tool === "head"} className={tool === "head" ? "on" : ""} onClick={() => onTool("head")}><CanvasToolIcon kind="head" /></button>
    <button title="표 놓기" aria-label="표 놓기" aria-pressed={tool === "table"} className={tool === "table" ? "on" : ""} onClick={() => onTool("table")}><CanvasToolIcon kind="table" /></button>
    <button title="페이지 — 다음 단계" aria-label="페이지 — 다음 단계" onClick={onSoon}><CanvasToolIcon kind="page" /></button>
    <span className="scene-tool-rail-sep" />
    <button title="되돌리기 (Ctrl+Z)" aria-label="되돌리기 (Ctrl+Z)" onClick={onUndo}><CanvasToolIcon kind="undo" /></button>
    <button title="다시 (Ctrl+Shift+Z)" aria-label="다시 (Ctrl+Shift+Z)" onClick={onRedo}><CanvasToolIcon kind="redo" /></button>
    <span className="scene-tool-rail-sep" />
    <button title="노드 추가 (Tab)" aria-label="노드 추가 (Tab)" onClick={event => onAdd(event.currentTarget.getBoundingClientRect())}><CanvasToolIcon kind="add" /></button>
  </div>{tool === "memo" && board && createPortal(<div ref={paletteRef} className="scene-palette scene-memo-palette" role="group" aria-label="다음 메모 색"
    onMouseDown={event => { event.preventDefault(); event.stopPropagation(); }} onClick={event => event.stopPropagation()}>
    <div className="scene-palette-row">{MEMO_COLORS.map(color => <button key={color} className="scene-palette-dot" title={color} aria-label={`메모 색 ${color}`} aria-pressed={memoColor === color} style={{ background: color }} onClick={() => onMemoColor(color)} />)}</div>
  </div>, board)}</>;
}
