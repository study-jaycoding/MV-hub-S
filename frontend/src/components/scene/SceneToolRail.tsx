import { CanvasToolIcon, DrawEraserIcon, PenIcon, StrokeWidthIcon } from "../common/ViewIcons";
import { useLayoutEffect, useRef } from "react";
import { createPortal } from "react-dom";
import { MEMO_COLORS } from "../../lib/sceneMemo";
import { STROKE_COLORS } from "../../lib/sceneStroke";
import { SceneColorPalette } from "./SceneColorPalette";
import { useT } from "../../lib/i18n";

export type SceneRailTool = "select" | "hand" | "head" | "memo" | "table" | "draw" | "page";
export type DrawSettings = { tool: "pen" | "eraser"; width: 2 | 6; color: string };
type Props = {
  tool: SceneRailTool;
  memoColor?: string;
  onMemoColor?: (color: string) => void;
  drawSettings?: DrawSettings;
  onDrawSettings?: (settings: DrawSettings) => void;
  onTool: (tool: SceneRailTool) => void;
  onUndo: () => void;
  onRedo: () => void;
  onAdd?: (anchor: DOMRect) => void; // 없으면 ＋ 없음(어셋 그래프)
  onSoon?: () => void;
  pageDisabled?: boolean;
  notesDisabled?: boolean;
  notes?: boolean; // false = 그리기·메모·제목·표 숨김(어셋 그래프 4단추, 설계 v3 §5)
  page?: boolean;
  label?: string;
};

export function SceneToolRail({ tool, memoColor, onMemoColor, drawSettings, onDrawSettings, onTool, onUndo, onRedo, onAdd, pageDisabled, notes = true, notesDisabled = false, page = true, label = "캔버스 도구" }: Props) {
  const t = useT();
  const railRef = useRef<HTMLDivElement>(null), memoRef = useRef<HTMLButtonElement>(null), drawRef = useRef<HTMLButtonElement>(null);
  const paletteRef = useRef<HTMLDivElement>(null);
  const board = railRef.current?.parentElement;
  useLayoutEffect(() => {
    const palette = paletteRef.current, button = tool === "draw" ? drawRef.current : memoRef.current;
    if ((tool !== "memo" && tool !== "draw") || !board || !palette || !button) return;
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
  // 메모·그리기 색 칸은 막대 단추 위치를 재서 붙는다 — 칸이 열린 동안은 막대를 줄이지 않는다(scene.css .open)
  return <><div ref={railRef} className={"scene-tool-rail" + (tool === "memo" || tool === "draw" ? " open" : "")} role="toolbar" aria-label={t(label)}
    onMouseDown={event => { event.preventDefault(); event.stopPropagation(); }}
    onClick={event => event.stopPropagation()} onDoubleClick={event => event.stopPropagation()}>
    <button title={t("선택")} aria-label={t("선택")} aria-pressed={tool === "select"} className={tool === "select" ? "on" : ""} onClick={() => onTool("select")}><CanvasToolIcon kind="select" /></button>
    <button title={t("손 — 끌어서 화면 이동")} aria-label={t("손 — 끌어서 화면 이동")} aria-pressed={tool === "hand"} className={tool === "hand" ? "on" : ""} onClick={() => onTool("hand")}><CanvasToolIcon kind="hand" /></button>
    <span className="scene-tool-rail-sep" />
    {notes && <>
    <button disabled={notesDisabled} ref={drawRef} title={t("그리기")} aria-label={t("그리기")} aria-pressed={tool === "draw"} className={"has-subtools" + (tool === "draw" ? " on" : "")} onClick={() => onTool("draw")}><CanvasToolIcon kind="draw" /></button>
    <button disabled={notesDisabled} ref={memoRef} title={t("메모 놓기")} aria-label={t("메모 놓기")} aria-pressed={tool === "memo"} className={"has-subtools" + (tool === "memo" ? " on" : "")} onClick={() => onTool("memo")}><CanvasToolIcon kind="note" /></button>
    <button disabled={notesDisabled} title={t("제목(Head) 놓기")} aria-label={t("제목(Head) 놓기")} aria-pressed={tool === "head"} className={tool === "head" ? "on" : ""} onClick={() => onTool("head")}><CanvasToolIcon kind="head" /></button>
    <button disabled={notesDisabled} title={t("표 놓기")} aria-label={t("표 놓기")} aria-pressed={tool === "table"} className={tool === "table" ? "on" : ""} onClick={() => onTool("table")}><CanvasToolIcon kind="table" /></button>
    </>}
    {page && <button title={t("페이지 놓기")} aria-label={t("페이지 놓기")} aria-pressed={tool === "page"} disabled={pageDisabled} className={tool === "page" ? "on" : ""} onClick={() => onTool("page")}><CanvasToolIcon kind="page" /></button>}
    {(notes || page) && <span className="scene-tool-rail-sep" />}
    <button title={t("되돌리기 (Ctrl+Z)")} aria-label={t("되돌리기 (Ctrl+Z)")} onClick={onUndo}><CanvasToolIcon kind="undo" /></button>
    <button title={t("다시 (Ctrl+Shift+Z)")} aria-label={t("다시 (Ctrl+Shift+Z)")} onClick={onRedo}><CanvasToolIcon kind="redo" /></button>
    {onAdd && <><span className="scene-tool-rail-sep" />
    <button title={t("노드 추가 (Tab)")} aria-label={t("노드 추가 (Tab)")} onClick={event => onAdd(event.currentTarget.getBoundingClientRect())}><CanvasToolIcon kind="add" /></button></>}
  </div>{!notesDisabled && tool === "memo" && board && onMemoColor && createPortal(<div ref={paletteRef} className="scene-palette scene-memo-palette" role="group" aria-label={t("다음 메모 색")}
    onMouseDown={event => { event.preventDefault(); event.stopPropagation(); }} onClick={event => event.stopPropagation()}>
    <div className="scene-palette-row">{MEMO_COLORS.map(color => <button key={color} className="scene-palette-dot" title={color} aria-label={t("메모 색 {color}").replace("{color}", color)} aria-pressed={memoColor === color} style={{ background: color }} onClick={() => onMemoColor(color)} />)}</div>
  </div>, board)}{!notesDisabled && tool === "draw" && board && drawSettings && onDrawSettings && createPortal(<div ref={paletteRef} className="scene-draw-palette" role="toolbar" aria-label={t("그리기 도구")}
    onMouseDown={event => { event.preventDefault(); event.stopPropagation(); }} onClick={event => event.stopPropagation()} onDoubleClick={event => event.stopPropagation()}>
    <div className="scene-draw-tools">
      <button title={t("펜")} aria-label={t("펜")} aria-pressed={drawSettings.tool === "pen"} className={drawSettings.tool === "pen" ? "on" : ""} onClick={() => onDrawSettings({ ...drawSettings, tool: "pen" })}><PenIcon /></button>
      <button title={t("지우개")} aria-label={t("지우개")} aria-pressed={drawSettings.tool === "eraser"} className={drawSettings.tool === "eraser" ? "on" : ""} onClick={() => onDrawSettings({ ...drawSettings, tool: "eraser" })}><DrawEraserIcon /></button>
      <span className="scene-minimap-sep" />
      {([2, 6] as const).map(width => <button key={width} title={t(width === 2 ? "얇게" : "굵게")} aria-label={t(width === 2 ? "얇게" : "굵게")} aria-pressed={drawSettings.width === width} className={drawSettings.width === width ? "on" : ""} onClick={() => onDrawSettings({ ...drawSettings, width })}><StrokeWidthIcon width={width} /></button>)}
      <span className="scene-minimap-sep" />
      <SceneColorPalette label="선" value={drawSettings.color} customValue={drawSettings.color} colors={[STROKE_COLORS]} onPick={color => color && onDrawSettings({ ...drawSettings, color })} onCustom={color => onDrawSettings({ ...drawSettings, color })} />
    </div>
  </div>, board)}</>;
}
