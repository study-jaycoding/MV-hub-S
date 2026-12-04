import { forwardRef, memo, useCallback, useImperativeHandle, useLayoutEffect, useRef, useState, type MouseEvent, type PointerEvent, type RefObject } from "react";
import { createPortal } from "react-dom";
import type { GraphNotesData } from "../../../api";
import type { SceneCard } from "../../../lib/scenes";
import type { HeadStyle } from "../../../lib/sceneHead";
import { MEMO_SIZE, MEMO_MIN_SIZE, cleanMemoStyle, normalizeMemoCard } from "../../../lib/sceneMemo";
import { editTable, normalizeTableCard, tableCellStyle, tableSelectionCells, type TableAction, type TableSelection } from "../../../lib/sceneTable";
import { useSceneDrawing } from "../../../lib/useSceneDrawing";
import { useSceneDragSession } from "../../../lib/useSceneDragSession";
import { useSceneTableResize } from "../../../lib/useSceneTableResize";
import { backgroundKeysBlocked, isTypingTarget } from "../../../lib/keyGate";
import { isKeyHandled, markKeyHandled } from "../../../lib/keyHandled";
import { MemoCard } from "../../scene/cards/MemoCard";
import { HeadCard } from "../../scene/cards/HeadCard";
import { StrokeCard } from "../../scene/cards/StrokeCard";
import { TableCard } from "../../scene/cards/TableCard";
import { SceneHeadToolbar } from "../../scene/SceneHeadToolbar";
import { SceneObjectToolbar, type SceneObjectToolbarProps } from "../../scene/SceneObjectToolbar";
import { SceneStrokeToolbar } from "../../scene/SceneStrokeToolbar";
import { restyleStroke } from "../../../lib/sceneStroke";
import type { DrawSettings, SceneRailTool } from "../../scene/SceneToolRail";
import type { GraphNotesSession } from "./assetGraphNotes";

export interface GraphNotesHandle {
  press: (event: PointerEvent<HTMLDivElement>) => boolean;
  clear: () => void;
  finish: () => void;
  blocksKeys: () => boolean;
}
type Bounds = { id: string; w: number; h: number }[];
interface Props {
  data: GraphNotesData; session: GraphNotesSession; disabled: boolean; reset: number;
  tool: SceneRailTool; drawSettings: DrawSettings; memoColor: string;
  onTool: (tool: SceneRailTool) => void;
  onChange: (data: GraphNotesData, chain?: string) => void;
  onSelect: () => void; onBounds: (bounds: Bounds) => void;
  onBreakChain: () => void; isGraphKey: (event: KeyboardEvent) => boolean;
  toWorld: (x: number, y: number) => { x: number; y: number }; zoom: () => number;
  /** 서식 막대 자리 — board = 그래프 판(.agv, 막대를 여기에 띄운다), camera = 판 화면 값(바뀔 때 알림) */
  board: RefObject<HTMLDivElement>; camera: SceneObjectToolbarProps["cameraSource"];
}
const noop = () => {};

export const GraphNotesLayer = memo(forwardRef<GraphNotesHandle, Props>(function GraphNotesLayer(props, ref) {
  const { data, session, disabled, reset, tool, drawSettings, memoColor, onTool, onChange, onSelect, onBounds, toWorld, zoom, onBreakChain, isGraphKey, board, camera } = props;
  const root = useRef<HTMLDivElement>(null), path = useRef<SVGPathElement>(null);
  const [selected, setSelected] = useState<string | null>(null), [editing, setEditing] = useState<string | null>(null);
  const [part, setPart] = useState<TableSelection | null>(null);
  const state = useRef({ data, selected, editing, part, disabled }); state.current = { data, selected, editing, part, disabled };
  const tableFinish = useRef<(() => void) | null>(null), resizeFinish = useRef<(() => void) | null>(null);
  const elements = useRef(new Map<string, HTMLDivElement>());
  const drag = useSceneDragSession();
  const change = (items: SceneCard[], chain?: string) => {
    if (state.current.disabled) return;
    const next = { ...state.current.data, items };
    state.current.data = next; onChange(next, chain);
  };
  const update = (id: string, patch: Partial<SceneCard>, chain?: string) => {
    const items = state.current.data.items, card = items.find(item => item.id === id);
    if (!card || Object.entries(patch).every(([key, value]) => card[key as keyof SceneCard] === value)) return;
    change(items.map(item => item.id === id ? { ...item, ...patch } : item), chain);
  };
  const text = (id: string, value: string) => update(id, { text: value }, `note-text:${id}`);
  const finish = () => {
    tableFinish.current?.(); resizeFinish.current?.();
    // Read the live textarea too: unmount can precede compositionend/blur.
    const input = root.current?.querySelector<HTMLTextAreaElement>(".scene-memonode-edit, .scene-headnode-edit");
    if (input && state.current.editing) text(state.current.editing, input.value);
    drag.settle();
    onBreakChain();
  };
  const finishRef = useRef(finish); finishRef.current = finish;
  useLayoutEffect(() => session.registerFinish(() => finishRef.current()), [session]);
  useLayoutEffect(() => { setSelected(null); setEditing(null); setPart(null); drag.discard(); drag.abort(); }, [session, reset, disabled, drag.discard, drag.abort]);
  const choose = (id: string) => { if (state.current.selected !== id) onBreakChain(); setSelected(id); state.current.selected = id; onSelect(); };
  const editText = (id: string | null) => {
    if (state.current.editing !== id) onBreakChain();
    setEditing(id); state.current.editing = id;
  };
  const selectPart = (value: TableSelection) => {
    if (state.current.disabled) return;
    const previous = state.current.part;
    if (previous?.editing && (previous.cardId !== value.cardId || previous.row !== value.row || previous.col !== value.col || value.axis)) tableFinish.current?.();
    if (previous?.cardId !== value.cardId || previous.row !== value.row || previous.col !== value.col || !!previous.editing !== !!value.editing) onBreakChain();
    choose(value.cardId); setPart(value); state.current.part = value;
  };
  const clear = () => { finish(); setSelected(null); setEditing(null); setPart(null); };
  const commitTable = (id: string, action: TableAction) => {
    const items = state.current.data.items, card = items.find(item => item.id === id);
    const next = card && editTable(card, action);
    if (!next || state.current.disabled) return false;
    change(items.map(item => item.id === id ? next : item), action.type === "text" ? `note-text:${id}` : undefined);
    return true;
  };
  // 서식 막대 — 캔버스 styleMemo·styleHead·editSelectedTable 과 같은 검사(features/canvas/edits.ts)
  const styleNote = (id: string, style: HeadStyle & Pick<SceneCard, "hideAuthor">) => {
    const items = state.current.data.items, card = items.find(item => item.id === id);
    if (!card || (card.locked && Object.keys(style).some(key => key !== "locked"))) return;
    let next: SceneCard;
    if (card.kind === "memo") {
      const clean = cleanMemoStyle(style);
      if (!clean) return;
      next = normalizeMemoCard({ ...card, ...clean });
    } else {
      const patch = { ...style };
      if (patch.fontSize !== undefined) {
        if (!Number.isFinite(patch.fontSize)) return;
        patch.fontSize = Math.max(12, Math.min(200, Math.round(patch.fontSize)));
      }
      if (patch.bg !== undefined && !/^#[0-9a-f]{6}$/i.test(patch.bg)) return;
      next = { ...card, ...patch };
      if ("bg" in patch && !patch.bg) delete next.bg; // 배경 없음 = 칸을 지운다
    }
    if (JSON.stringify(next) !== JSON.stringify(card)) change(items.map(item => item.id === id ? next : item));
  };
  const editTableNote = (id: string, action: TableAction) => {
    if (action.type !== "text") tableFinish.current?.();
    if (commitTable(id, action) && action.type === "axis") { const value = { cardId: id }; setPart(value); state.current.part = value; }
  };
  // 펜 선 막대 — 캔버스 styleStroke 와 같은 검사(restyleStroke). 사용자 색을 끄는 동안은 되돌리기 한 칸으로 잇는다.
  const customStroke = useRef(false);
  const styleStroke = (id: string, style: Parameters<typeof restyleStroke>[1]) => {
    const items = state.current.data.items, card = items.find(item => item.id === id), next = card && restyleStroke(card, style);
    if (next) change(items.map(item => item.id === id ? next : item), customStroke.current ? `note-stroke:${id}` : undefined);
  };
  const endCustomStroke = () => { if (customStroke.current) { customStroke.current = false; onBreakChain(); } };
  const removeNote = (id: string) => { change(state.current.data.items.filter(item => item.id !== id)); clear(); };
  const resizeTable = useSceneTableResize({ beginDrag: drag.begin, settle: drag.settle, hold: noop, release: noop,
    current: id => state.current.data.items.find(item => item.id === id), zoom, commit: commitTable,
    finishText: () => tableFinish.current?.(), target: session, registerFinish: fn => { resizeFinish.current = fn; } });
  const create = (card: SceneCard) => {
    const next = { ...card, id: crypto.randomUUID() };
    change([...state.current.data.items, next]); choose(next.id);
    setPart(null); setEditing(next.kind === "memo" || next.kind === "head" ? next.id : null);
  };
  const draw = useSceneDrawing({ target: session, beginDrag: drag.begin, pathRef: path, settings: drawSettings,
    toCanvas: toWorld, zoom, strokes: data.items.filter(item => item.kind === "stroke"),
    eligible: id => !state.current.disabled && !state.current.data.items.find(item => item.id === id)?.locked,
    valid: () => !state.current.disabled, element: id => elements.current.get(id), hold: noop, release: noop,
    create, remove: ids => change(state.current.data.items.filter(item => !ids.includes(item.id))) });
  const drawPress = useRef(false);
  useLayoutEffect(() => {
    const down = (event: globalThis.MouseEvent) => { if (drawPress.current) { drawPress.current = false; event.preventDefault(); } };
    const up = () => { drawPress.current = false; };
    window.addEventListener("mousedown", down, true); window.addEventListener("pointerup", up, true); window.addEventListener("pointercancel", up, true);
    return () => { window.removeEventListener("mousedown", down, true); window.removeEventListener("pointerup", up, true); window.removeEventListener("pointercancel", up, true); };
  }, []);
  useImperativeHandle(ref, () => ({
    finish, clear, blocksKeys: () => !!state.current.editing || !!state.current.part,
    press: event => {
      if (disabled || event.button !== 0 || tool === "select" || tool === "hand") return false;
      finish();
      // pointerdown preventDefault stops Chrome's compat mousemove/mouseup, which drawing listens to — block this press's mousedown instead.
      if (tool === "draw") { drawPress.current = true; draw(event); }
      else {
        event.preventDefault();
        const point = toWorld(event.clientX, event.clientY);
        if (tool === "memo") create(normalizeMemoCard({ id: "", kind: "memo", ...point, text: "", w: MEMO_SIZE, h: MEMO_SIZE, bg: memoColor }));
        if (tool === "head") create({ id: "", kind: "head", ...point, text: "", fontSize: 32 });
        if (tool === "table") create(normalizeTableCard({ id: "", kind: "table", ...point }));
        onTool("select");
      }
      return true;
    },
  }));
  // Capture before AssetsView's window Backspace handler, including BODY focus.
  const keyRef = useRef<(e: KeyboardEvent) => void>(noop);
  keyRef.current = event => {
    if (disabled || isKeyHandled(event) || backgroundKeysBlocked() || isTypingTarget(event.target) || event.isComposing) return;
    const active = document.activeElement;
    if (active && active !== document.body && !root.current?.closest(".agv")?.contains(active)) return;
    if (event.key === "Escape" && (tool !== "select" || selected)) {
      if (tool !== "select") onTool("select"); else clear();
      event.preventDefault(); markKeyHandled(event); return;
    }
    if ((event.key === "Delete" || event.key === "Backspace") && selected) {
      event.preventDefault(); markKeyHandled(event);
      if (part?.axis && part.index !== undefined) commitTable(selected, { type: "axis", axis: part.axis, operation: "delete", index: part.index });
      else if (part?.row !== undefined && part.col !== undefined) commitTable(selected, { type: "clear", cells: tableSelectionCells(part) });
      else { change(state.current.data.items.filter(item => item.id !== selected)); clear(); }
      return;
    }
    if ((part || editing) && isGraphKey(event)) { markKeyHandled(event); event.preventDefault(); }
  };
  useLayoutEffect(() => {
    const key = (event: KeyboardEvent) => keyRef.current(event);
    window.addEventListener("keydown", key, true);
    return () => window.removeEventListener("keydown", key, true);
  }, []);
  // 펜 선을 잡는 띠 = 화면 10px(캔버스 DrawOverlay 와 같은 값). 없으면 SVG 기본 굵기 1px 이라 선이 거의 안 잡힌다(Jay 12-04).
  useLayoutEffect(() => {
    const place = () => {
      const z = camera.getSnapshot().z, value = `${10 / z}px`, style = root.current?.style;
      if (z > 0 && style && style.getPropertyValue("--agv-stroke-hit") !== value) style.setProperty("--agv-stroke-hit", value);
    };
    place(); return camera.subscribe(place);
  }, [camera]);
  // 잰 크기 — 판(맞춤 보기·지도)에 알리고, 서식 막대 자리에도 쓴다(바뀔 때만 다시 그림)
  const [sizes, setSizes] = useState<Bounds>([]);
  const measure = useCallback(() => {
    const bounds = [...elements.current].map(([id, element]) => ({ id, w: element.offsetWidth, h: element.offsetHeight }));
    onBounds(bounds); setSizes(previous => JSON.stringify(previous) === JSON.stringify(bounds) ? previous : bounds);
  }, [onBounds]);
  useLayoutEffect(() => {
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    elements.current.forEach(element => observer.observe(element));
    return () => observer.disconnect();
  }, [data, editing, measure]);
  const move = (event: MouseEvent, card: SceneCard, resize = false) => {
    if (disabled || card.locked || event.button !== 0 || tool !== "select") return;
    event.preventDefault(); event.stopPropagation(); finish(); choose(card.id);
    const element = elements.current.get(card.id)!;
    const start = { x: event.clientX, y: event.clientY }, before = element.getAttribute("style");
    let patch: Partial<SceneCard> | null = null;
    const paint = (e: globalThis.MouseEvent) => {
      const dx = (e.clientX - start.x) / zoom(), dy = (e.clientY - start.y) / zoom();
      if (resize) {
        patch = { w: Math.max(MEMO_MIN_SIZE.w, (card.w ?? MEMO_SIZE) + dx), h: Math.max(MEMO_MIN_SIZE.h, (card.h ?? MEMO_SIZE) + dy) };
        element.style.width = `${patch.w}px`; element.style.minHeight = `${patch.h}px`;
      } else { patch = { x: card.x + dx, y: card.y + dy }; element.style.left = `${patch.x}px`; element.style.top = `${patch.y}px`; }
    };
    const end = (save: boolean) => { if (before !== null) element.setAttribute("style", before); if (save && patch) update(card.id, patch); };
    drag.begin(paint, e => { paint(e); end(true); }, () => end(true), undefined, () => end(false));
  };
  // 고른 메모·제목·표·펜 선 하나 = 캔버스와 같은 서식 막대. 판(.agv)에 띄운다 — 노트층은 판 배율로 커지고 작아져서.
  //  막대 누름이 판의 선택 풀기·범위 선택으로 번지지 않게 pointerdown 을 여기서 멈춘다(mousedown 은 막대가 멈춘다).
  const chosen = selected && !disabled ? data.items.find(item => item.id === selected) : undefined;
  let toolbar = null;
  if (chosen && board.current && (chosen.kind === "memo" || chosen.kind === "head" || chosen.kind === "table" || chosen.kind === "stroke")) {
    const size = sizes.find(item => item.id === chosen.id);
    const anchor = { box: { x: chosen.x, y: chosen.y, w: size?.w ?? chosen.w ?? 0, h: size?.h ?? chosen.h ?? 0 }, boardRef: board, canvasRef: root, cameraSource: camera };
    let bar;
    if (chosen.kind === "stroke") bar = <SceneObjectToolbar key={chosen.id} target="stroke" headerHeight={0} {...anchor}>
      <SceneStrokeToolbar card={chosen} onStyle={style => styleStroke(chosen.id, style)} onDelete={() => removeNote(chosen.id)}
        onCustomStart={() => { customStroke.current = true; }} onCustomEnd={endCustomStroke} />
    </SceneObjectToolbar>;
    else if (chosen.kind === "table") {
      const safe = normalizeTableCard(chosen), own = part?.cardId === chosen.id ? part : null, axis = own?.axis, index = own?.index;
      const row = axis === "row" ? index : axis === "col" ? 0 : own?.anchor?.row ?? own?.row;
      const col = axis === "col" ? index : axis === "row" ? 0 : own?.anchor?.col ?? own?.col;
      const cells = own && !axis && own.row !== undefined ? tableSelectionCells(own) : undefined;
      bar = <SceneHeadToolbar key={`${chosen.id}:${own?.row}:${own?.col}:${axis}:${index}`} card={safe} {...anchor}
        tableTarget={{ style: tableCellStyle(safe.table, row, col), opts: safe.table.opts!,
          deleteLabel: axis === "row" ? "Delete row" : axis === "col" ? "Delete column" : "Delete table",
          deleteDisabled: axis === "row" ? safe.table.rows.length === 1 : axis === "col" ? safe.table.cols.length === 1 : false,
          onOption: (key, value) => editTableNote(chosen.id, { type: "option", key, value }) }}
        onStyle={style => editTableNote(chosen.id, style.locked !== undefined ? { type: "lock", locked: style.locked } : { type: "style", style, row: own?.row, col: own?.col, axis, index, cells })}
        onDelete={() => { if (axis && index !== undefined) editTableNote(chosen.id, { type: "axis", axis, operation: "delete", index }); else removeNote(chosen.id); }} />;
    } else bar = <SceneHeadToolbar key={chosen.id} card={chosen} {...anchor} onStyle={style => styleNote(chosen.id, style)} onDelete={() => removeNote(chosen.id)} />;
    toolbar = createPortal(<div className="agv-note-toolbar" onPointerDown={event => event.stopPropagation()}>{bar}</div>, board.current);
  }
  return <div ref={root} className="agv-notes" data-notes-layer="" onDoubleClick={event => event.stopPropagation()}>
    {data.items.map(card => <div key={card.id} ref={element => { if (element) elements.current.set(card.id, element); else elements.current.delete(card.id); }}
      data-graph-note={card.id} data-card-id={card.id}
      className={`scene-card scene-card-${card.kind} agv-note${selected === card.id ? " sel" : ""}${editing === card.id ? " editing" : ""}`}
      style={{ left: card.x, top: card.y, width: card.kind === "head" ? undefined : card.w, minHeight: card.h }}
      onPointerDown={event => {
        if (tool === "hand" || tool === "draw") return;
        event.stopPropagation();
        if (!disabled && event.button === 0 && !(event.target as HTMLElement).closest("textarea, button, .scene-resize, .scene-table-resize, .scene-table-line")) choose(card.id);
      }}
      onMouseDown={event => {
        const target = event.target as HTMLElement;
        if (target.closest("textarea, button, .scene-resize, .scene-table-resize, .scene-table-line")) return;
        // A table cell press still moves the table (like the canvas); a click without movement keeps the cell TableCard selected.
        if (!target.closest(".scene-table-cell")) setPart(null);
        move(event, card);
      }}>
      {card.kind === "memo" && <MemoCard card={card} editing={!disabled && editing === card.id} setEditTextId={editText} setNodeText={text}
        flushPending={noop} onResizeDown={(event) => move(event, card, true)} onHeight={noop} />}
      {card.kind === "head" && <HeadCard card={card} editing={!disabled && editing === card.id} setEditTextId={editText} setNodeText={text} flushPending={noop} />}
      {card.kind === "stroke" && <StrokeCard card={card} />}
      {card.kind === "table" && <TableCard card={card} selected={!disabled && selected === card.id} selection={disabled ? null : part}
        onSelection={selectPart} onEdit={action => commitTable(card.id, action)}
        onDrag={resizeTable} onHeight={noop} flushPending={noop} registerInput={fn => { tableFinish.current = fn; }} />}
    </div>)}
    <svg className="agv-note-drawing"><path ref={path} fill="none" strokeLinecap="round" strokeLinejoin="round" /></svg>
    {toolbar}
  </div>;
}));
