import { forwardRef, memo, useCallback, useImperativeHandle, useLayoutEffect, useRef, useState, type MouseEvent, type PointerEvent } from "react";
import type { GraphNotesData } from "../../../api";
import type { SceneCard } from "../../../lib/scenes";
import { MEMO_SIZE, MEMO_MIN_SIZE, normalizeMemoCard } from "../../../lib/sceneMemo";
import { editTable, normalizeTableCard, tableSelectionCells, type TableAction, type TableSelection } from "../../../lib/sceneTable";
import { useSceneDrawing } from "../../../lib/useSceneDrawing";
import { useSceneDragSession } from "../../../lib/useSceneDragSession";
import { useSceneTableResize } from "../../../lib/useSceneTableResize";
import { backgroundKeysBlocked, isTypingTarget } from "../../../lib/keyGate";
import { isKeyHandled, markKeyHandled } from "../../../lib/keyHandled";
import { MemoCard } from "../../scene/cards/MemoCard";
import { HeadCard } from "../../scene/cards/HeadCard";
import { StrokeCard } from "../../scene/cards/StrokeCard";
import { TableCard } from "../../scene/cards/TableCard";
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
}
const noop = () => {};

export const GraphNotesLayer = memo(forwardRef<GraphNotesHandle, Props>(function GraphNotesLayer(props, ref) {
  const { data, session, disabled, reset, tool, drawSettings, memoColor, onTool, onChange, onSelect, onBounds, toWorld, zoom, onBreakChain, isGraphKey } = props;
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
  useImperativeHandle(ref, () => ({
    finish, clear, blocksKeys: () => !!state.current.editing || !!state.current.part,
    press: event => {
      if (disabled || event.button !== 0 || tool === "select" || tool === "hand") return false;
      event.preventDefault(); finish();
      if (tool === "draw") draw(event);
      else {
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
  const measure = useCallback(() => {
    onBounds([...elements.current].map(([id, element]) => ({ id, w: element.offsetWidth, h: element.offsetHeight })));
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
        if (!(event.target as HTMLElement).closest("textarea, button, .scene-table-cell, .scene-resize, .scene-table-resize, .scene-table-line")) { setPart(null); move(event, card); }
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
  </div>;
}));
