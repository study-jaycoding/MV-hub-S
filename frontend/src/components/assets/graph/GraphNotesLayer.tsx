import { forwardRef, memo, useCallback, useImperativeHandle, useLayoutEffect, useRef, useState, type ComponentProps, type MouseEvent, type PointerEvent, type RefObject } from "react";
import { createPortal } from "react-dom";
import type { GraphNotesData } from "../../../api";
import type { SceneCard } from "../../../lib/scenes";
import type { HeadStyle } from "../../../lib/sceneHead";
import { MEMO_SIZE, MEMO_MIN_SIZE, cleanMemoStyle, normalizeMemoCard } from "../../../lib/sceneMemo";
import { editTable, normalizeTableCard, sizedTable, tableCellStyle, tableDragSize, tableSelectionCells, type TableAction, type TableSelection } from "../../../lib/sceneTable";
import { useSceneDrawing } from "../../../lib/useSceneDrawing";
import { useSceneDragSession } from "../../../lib/useSceneDragSession";
import { useSceneTableResize } from "../../../lib/useSceneTableResize";
import { backgroundKeysBlocked, isTypingTarget } from "../../../lib/keyGate";
import { isKeyHandled, markKeyHandled } from "../../../lib/keyHandled";
import { MemoCard } from "../../scene/cards/MemoCard";
import { HeadCard } from "../../scene/cards/HeadCard";
import { StrokeCard } from "../../scene/cards/StrokeCard";
import { TableCard, TablePlacementPreview, type TableGhost } from "../../scene/cards/TableCard";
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
  /** 여러 개 고르기·같이 옮기기(Jay 12-04) — 고른 노트, 판 범위(월드 좌표)로 고르기, 하나만 고르기, 판이 끄는 동안 직접 칠하기·확정·취소 */
  selection: () => string[];
  pick: (rect: { x0: number; y0: number; x1: number; y1: number }, additive: boolean) => void;
  only: (id: string) => void;
  paintMove: (dx: number, dy: number) => void;
  commitMove: (dx: number, dy: number, chain: string) => void;
  cancelMove: () => void;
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
  /** 판에 고른 카드가 있나 — 있으면 고른 노트를 잡는 누름은 판이 카드와 같이 끈다 */
  grouped: () => boolean;
}
const noop = () => {};
type TableProps = ComponentProps<typeof TableCard>;
type TableActions = { select: (id: string, value: TableSelection) => void; edit: (id: string, action: TableAction) => ReturnType<TableProps["onEdit"]>; register: TableProps["registerInput"] };
const NoteTable = memo(function NoteTable({ card, selected, selection, onDrag, actions }: Pick<TableProps, "card" | "selected" | "selection" | "onDrag"> & { actions: RefObject<TableActions> }) {
  const onSelection = useCallback((value: TableSelection) => actions.current!.select(card.id, value), [actions, card.id]);
  const onEdit = useCallback((action: TableAction) => actions.current!.edit(card.id, action), [actions, card.id]);
  const registerInput = useCallback((finish: (() => void) | null) => actions.current!.register(finish), [actions]);
  return <TableCard card={card} selected={selected} selection={selection} onSelection={onSelection} onEdit={onEdit}
    onDrag={onDrag} onHeight={noop} flushPending={noop} registerInput={registerInput} />;
});

export const GraphNotesLayer = memo(forwardRef<GraphNotesHandle, Props>(function GraphNotesLayer(props, ref) {
  const { data, session, disabled, reset, tool, drawSettings, memoColor, onTool, onChange, onSelect, onBounds, toWorld, zoom, onBreakChain, isGraphKey, board, camera, grouped } = props;
  const root = useRef<HTMLDivElement>(null), path = useRef<SVGPathElement>(null);
  // 고름 = 여러 개(누른 차례). 서식 막대·표 칸은 하나만 골랐을 때만(캔버스와 같음)
  const [selected, setSelected] = useState<string[]>([]), [editing, setEditing] = useState<string | null>(null);
  const [part, setPart] = useState<TableSelection | null>(null);
  const state = useRef({ data, selected, editing, part, disabled }); state.current = { data, selected, editing, part, disabled };
  const tableFinish = useRef<(() => void) | null>(null), resizeFinish = useRef<(() => void) | null>(null);
  const elements = useRef(new Map<string, HTMLDivElement>());
  const drag = useSceneDragSession();
  // 표 도구 미리보기(캔버스와 같음, Jay 12-10 시안 v5) — 끌어 정한 칸 수, 한 번 더 누르면 만든다. 도구·자리를 바꾸면 사라진다.
  const [ghost, setGhost] = useState<TableGhost | null>(null), ghostRef = useRef(ghost);
  const putGhost = (next: TableGhost | null) => { ghostRef.current = next; setGhost(next); };
  useLayoutEffect(() => { ghostRef.current = null; setGhost(null); }, [tool, session, reset, disabled]);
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
  useLayoutEffect(() => {
    state.current.selected = []; state.current.editing = null; state.current.part = null;
    setSelected([]); setEditing(null); setPart(null); drag.discard(); drag.abort();
  }, [session, reset, disabled, drag.discard, drag.abort]);
  useLayoutEffect(() => {
    const ids = new Set(data.items.map(item => item.id)), current = state.current;
    if (current.selected.some(id => !ids.has(id))) {
      current.selected = current.selected.filter(id => ids.has(id)); setSelected(current.selected);
    }
    if (current.editing && !ids.has(current.editing)) { current.editing = null; setEditing(null); }
    if (current.part && !ids.has(current.part.cardId)) { current.part = null; setPart(null); }
  }, [data]);
  const blocksKeys = () => state.current.data.items.some(item => item.id === state.current.editing || item.id === state.current.part?.cardId);
  // 같은 목록이면 다시 그리지 않는다 — 판을 누를 때마다 빈 고름을 다시 비운다(노트층은 카드 끌기에 다시 그리지 않음)
  const select = (ids: string[]) => { state.current.selected = ids; setSelected(prev => prev.length === ids.length && prev.every((id, i) => id === ids[i]) ? prev : ids); };
  const choose = (id: string) => {
    const previous = state.current.selected;
    if (previous.length !== 1 || previous[0] !== id) onBreakChain();
    select([id]); onSelect();
  };
  // Ctrl/Shift 누르기·범위 = 판의 카드 고름은 그대로 두고 노트만 넣고 뺀다
  const selectMany = (ids: string[]) => { finish(); setEditing(null); state.current.editing = null; setPart(null); state.current.part = null; select(ids); };
  const editText = (id: string | null) => {
    if (state.current.editing !== id) onBreakChain();
    setEditing(id); state.current.editing = id;
  };
  const selectPart = (value: TableSelection) => {
    if (state.current.disabled || !state.current.data.items.some(item => item.id === value.cardId && item.kind === "table")) return;
    const previous = state.current.part;
    if (previous?.editing && (previous.cardId !== value.cardId || previous.row !== value.row || previous.col !== value.col || value.axis)) tableFinish.current?.();
    if (previous?.cardId !== value.cardId || previous.row !== value.row || previous.col !== value.col || !!previous.editing !== !!value.editing) onBreakChain();
    choose(value.cardId); setPart(value); state.current.part = value;
  };
  const clear = () => { finish(); select([]); setEditing(null); setPart(null); };
  const commitTable = (id: string, action: TableAction) => {
    const items = state.current.data.items, card = items.find(item => item.id === id);
    const next = card && editTable(card, action);
    if (!next || state.current.disabled) return false;
    change(items.map(item => item.id === id ? next : item), action.type === "text" ? `note-text:${id}` : undefined);
    return true;
  };
  const tableActions = useRef<TableActions>(null!);
  tableActions.current = { select: (id, value) => { if (freshTable.current !== id) selectPart(value); },
    edit: (id, action) => {
      const changed = commitTable(id, action), current = state.current.data.items.find(item => item.id === id);
      return current && !state.current.disabled && (changed || (action.type === "text" && current.table?.cells[action.row]?.[action.col] === action.text)) ? current : false;
    }, register: fn => { tableFinish.current = fn; } };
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
  // 글쓰기(조합 중 포함)를 먼저 확정한다 — 지운 뒤엔 확정할 표가 없어 되돌리기로 살린 표에 마지막 글이 빠졌다
  const removeNote = (id: string) => { finish(); change(state.current.data.items.filter(item => item.id !== id)); clear(); };
  // 판이 끄는 여러 개 옮기기 — 고른 노트 중 잠기지 않은 것만(캔버스와 같음). 끄는 동안은 자리만 직접 바꾸고 놓을 때 한 번 저장한다.
  const moving = useRef<Map<string, string | null> | null>(null), skipMove = useRef(false);
  // 이번 누름 전에 혼자 골라져 있지 않던 표 — 그 누름의 칸 고르기는 버린다(첫 누름 = 표 통째, 다음 누름부터 칸 — Jay 12-04)
  const freshTable = useRef<string | null>(null);
  const movable = () => state.current.disabled ? [] : state.current.selected.filter(id => state.current.data.items.some(item => item.id === id && !item.locked));
  const paintMove = (dx: number, dy: number) => {
    const saved = (moving.current ??= new Map(movable().flatMap(id => { const element = elements.current.get(id); return element ? [[id, element.getAttribute("style")] as const] : []; })));
    for (const id of saved.keys()) {
      const element = elements.current.get(id), card = state.current.data.items.find(item => item.id === id);
      if (element && card) { element.style.left = `${card.x + dx}px`; element.style.top = `${card.y + dy}px`; }
    }
  };
  const endMove = (save: boolean, dx = 0, dy = 0, chain?: string) => {
    const saved = moving.current; moving.current = null;
    for (const [id, style] of saved ?? []) { const element = elements.current.get(id); if (element && style !== null) element.setAttribute("style", style); }
    const ids = new Set(saved ? saved.keys() : movable());
    if (save && ids.size && (dx || dy)) change(state.current.data.items.map(item => ids.has(item.id) ? { ...item, x: item.x + dx, y: item.y + dy } : item), chain);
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
  const drawPress = useRef(false);
  useLayoutEffect(() => {
    const down = (event: globalThis.MouseEvent) => { if (drawPress.current) { drawPress.current = false; event.preventDefault(); } };
    const up = () => { drawPress.current = false; };
    window.addEventListener("mousedown", down, true); window.addEventListener("pointerup", up, true); window.addEventListener("pointercancel", up, true);
    return () => { window.removeEventListener("mousedown", down, true); window.removeEventListener("pointerup", up, true); window.removeEventListener("pointercancel", up, true); };
  }, []);
  // 표 도구(캔버스 SceneBoard 와 같음) — 미리보기가 놓여 있으면 그 칸 수로 만든다. 아니면 누른 곳을 한 모서리로 끌어 칸 수를 정한다(누르기만 = 3×3).
  const pressTable = (event: PointerEvent<HTMLDivElement>) => {
    const placed = ghostRef.current?.placed ? ghostRef.current : null;
    if (placed) {
      event.preventDefault(); putGhost(null);
      create(normalizeTableCard({ id: "", kind: "table", x: placed.x, y: placed.y, table: sizedTable(placed.rows, placed.cols) }));
      onTool("select"); return;
    }
    drawPress.current = true; // 끌기는 mousemove·mouseup 을 듣는다 — 그리기처럼 pointerdown 대신 이 누름의 mousedown 을 막는다
    const at = toWorld(event.clientX, event.clientY), sx = event.clientX, sy = event.clientY;
    const place = () => { if (ghostRef.current) putGhost({ ...ghostRef.current, placed: true }); };
    let moved = false;
    putGhost({ x: Math.round(at.x), y: Math.round(at.y), rows: 3, cols: 3, placed: false });
    drag.begin(m => {
      const now = ghostRef.current;
      if (!now || (!moved && Math.abs(m.clientX - sx) + Math.abs(m.clientY - sy) < 4)) return;
      moved = true;
      const next = tableDragSize(at, toWorld(m.clientX, m.clientY)); // 칸 수·자리가 그대로면 다시 그리지 않는다
      if (next.rows !== now.rows || next.cols !== now.cols || next.x !== now.x || next.y !== now.y) putGhost({ ...next, placed: false });
    }, place, place, undefined, () => putGhost(null)); // Esc(끄는 중) = 미리보기만 지운다
  };
  useImperativeHandle(ref, () => ({
    finish, clear, blocksKeys,
    selection: () => state.current.selected.filter(id => state.current.data.items.some(item => item.id === id)),
    pick: (rect, additive) => {
      if (state.current.disabled) return;
      // 판 카드와 같은 규칙 — 잰 상자가 범위와 겹치면
      const hit = state.current.data.items.filter(card => {
        const element = elements.current.get(card.id), w = element?.offsetWidth ?? card.w ?? 0, h = element?.offsetHeight ?? card.h ?? 0;
        return card.x + w >= rect.x0 && card.x <= rect.x1 && card.y + h >= rect.y0 && card.y <= rect.y1;
      }).map(card => card.id);
      if (hit.length || !additive) selectMany(additive ? [...new Set([...state.current.selected, ...hit])] : hit);
    },
    only: choose,
    paintMove, commitMove: (dx, dy, chain) => endMove(true, dx, dy, chain), cancelMove: () => endMove(false),
    press: event => {
      if (disabled || event.button !== 0 || tool === "select" || tool === "hand") return false;
      finish();
      // pointerdown preventDefault stops Chrome's compat mousemove/mouseup, which drawing listens to — block this press's mousedown instead.
      if (tool === "draw") { drawPress.current = true; draw(event); }
      else if (tool === "table") pressTable(event);
      else {
        event.preventDefault();
        const point = toWorld(event.clientX, event.clientY);
        if (tool === "memo") create(normalizeMemoCard({ id: "", kind: "memo", ...point, text: "", w: MEMO_SIZE, h: MEMO_SIZE, bg: memoColor }));
        if (tool === "head") create({ id: "", kind: "head", ...point, text: "", fontSize: 32 });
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
    if (event.key === "Escape" && (tool !== "select" || selected.length)) {
      if (tool === "table" && ghostRef.current) { drag.discard(); putGhost(null); } // 표 미리보기만 지우고 도구는 그대로(캔버스와 같음)
      else {
        if (tool === "draw") drag.discard();
        if (tool !== "select") onTool("select"); else clear();
      }
      event.preventDefault(); markKeyHandled(event); return;
    }
    if ((event.key === "Delete" || event.key === "Backspace") && selected.length) {
      event.preventDefault(); markKeyHandled(event);
      const one = selected.length === 1 ? selected[0] : null;
      if (one && part?.axis && part.index !== undefined) commitTable(one, { type: "axis", axis: part.axis, operation: "delete", index: part.index });
      else if (one && part?.row !== undefined && part.col !== undefined) commitTable(one, { type: "clear", cells: tableSelectionCells(part) });
      else {
        // 고른 노트 전부 — 잠긴 것은 남긴다(캔버스 deleteCards 와 같음). 판의 카드(파일)는 여기서 지우지 않는다.
        const gone = new Set(state.current.data.items.filter(item => selected.includes(item.id) && !item.locked).map(item => item.id));
        if (gone.size) { change(state.current.data.items.filter(item => !gone.has(item.id))); clear(); }
      }
      return;
    }
    if (blocksKeys() && isGraphKey(event)) { markKeyHandled(event); event.preventDefault(); }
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
  const measured = useRef<Bounds>([]), reportBounds = useRef(onBounds); reportBounds.current = onBounds;
  const measure = useCallback(() => {
    const bounds = [...elements.current].map(([id, element]) => ({ id, w: element.offsetWidth, h: element.offsetHeight }));
    if (JSON.stringify(measured.current) === JSON.stringify(bounds)) return;
    measured.current = bounds; reportBounds.current(bounds); setSizes(bounds);
  }, []);
  const membership = JSON.stringify(data.items.map(item => [item.id, item.kind]));
  useLayoutEffect(() => {
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    elements.current.forEach(element => observer.observe(element));
    return () => observer.disconnect();
  }, [membership, session, measure]);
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
  const one = selected.length === 1 ? selected[0] : null;
  const chosen = one && !disabled ? data.items.find(item => item.id === one) : undefined;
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
      className={`scene-card scene-card-${card.kind} agv-note${selected.includes(card.id) ? " sel" : ""}${editing === card.id ? " editing" : ""}`}
      style={{ left: card.x, top: card.y, width: card.kind === "head" ? undefined : card.w, minHeight: card.h }}
      onPointerDown={event => {
        if (tool === "hand" || tool === "draw" || tool === "table") return; // 표 도구 = 노트 위 누름도 판이 받는다(판 어디든 — 캔버스와 같게)
        skipMove.current = false;
        // 기준 = 누르기 전에 골라져 있었나(캔버스와 같음 — 여럿 중 하나로 골라져 있으면 첫 누름 아님)
        const wasSelected = state.current.selected.includes(card.id);
        freshTable.current = card.kind === "table" && !wasSelected ? card.id : null;
        const free = !disabled && event.button === 0 && !(event.target as HTMLElement).closest("textarea, button, .scene-resize, .scene-table-resize, .scene-table-line");
        // 서식 막대 크기 입력칸 같은 바깥 입력칸에 초점이 남으면 값이 확정 안 되고 Delete·Ctrl+Z 도 그 칸으로 간다 — 판으로 옮겨 확정(blur)
        const active = document.activeElement;
        if (free && active instanceof HTMLElement && active.matches("input, textarea, select") && !event.currentTarget.contains(active)) board.current?.focus({ preventScroll: true });
        if (free && tool === "select") {
          // 고른 표의 칸 위 Ctrl/Shift = 칸 넣고 빼기·범위(표가 받아 그 표로 좁힌다 — 캔버스와 같음). 노트 넣고 빼기가 먼저 가로채면 표 고름이 빠졌다
          if (wasSelected && (event.target as HTMLElement).closest(".scene-table-cell") && (event.ctrlKey || event.metaKey || event.shiftKey)) { event.stopPropagation(); return; }
          if (event.ctrlKey || event.metaKey || event.shiftKey) {
            event.stopPropagation(); skipMove.current = true;
            const ids = state.current.selected;
            selectMany(ids.includes(card.id) ? ids.filter(id => id !== card.id) : [...ids, card.id]); return;
          }
          // 여럿 고른 것(노트 둘 이상이나 판 카드와 함께) 중 하나를 잡으면 판이 고른 것 전부를 같이 끈다 — 판으로 보낸다
          const ids = state.current.selected;
          if (ids.includes(card.id) && !card.locked && (ids.length > 1 || grouped())) { skipMove.current = true; return; }
        }
        event.stopPropagation();
        // 다른 표의 칸 고름이 남으면 Delete 가 새 표의 그 자리 칸을 지운다 — 글쓰던 칸은 확정하고 비운다
        if (free && freshTable.current) { tableFinish.current?.(); setPart(null); state.current.part = null; }
        if (free) choose(card.id);
      }}
      onMouseDown={event => {
        if (skipMove.current) { skipMove.current = false; event.preventDefault(); return; }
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
      {card.kind === "table" && <NoteTable card={card} selected={!disabled && one === card.id} selection={!disabled && part?.cardId === card.id ? part : null}
        onDrag={resizeTable} actions={tableActions} />}
    </div>)}
    <svg className="agv-note-drawing"><path ref={path} fill="none" strokeLinecap="round" strokeLinejoin="round" /></svg>
    {toolbar}
    {ghost && board.current && createPortal(<TablePlacementPreview ghost={ghost} boardRef={board} cameraSource={camera} />, board.current)}
  </div>;
}));
