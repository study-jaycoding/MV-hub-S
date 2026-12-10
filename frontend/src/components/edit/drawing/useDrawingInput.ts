// 그리기 입력 — 수정 창(PartialEditModal)에서 그대로 떼어 낸 획·도구·색·굵기·글자 입력·포인터 처리.
// 코멘트 그림(CommentDrawModal)도 같은 도구를 쓴다(설계 §2). 동작은 수정 창의 것과 같다.
import { useEffect, useRef, useState } from "react";
import { useOutsideMouseDown } from "../../../lib/useOutsideMouseDown";
import {
  COLORS, DEFAULT_COLOR, TEXT_FONT, drawItem, itemBox, mapItem, textPx, unionBox,
  type Box, type DrawItem, type PenStroke, type ShapeItem, type ShapeKind,
} from "./strokes";

const LS_COLOR = "ch.partialEdit.color";
const LS_TOOL = "ch.partialEdit.tool";

export type DrawTool = "select" | "pen" | "erase" | "shape" | "text";
// 선택 상자 손잡이 — 상자 폭·높이에 대한 자리(0·0.5·1). 모서리 = 비율 그대로, 변 = 한쪽만.
export const SELECT_HANDLES: [number, number][] = [[0, 0], [0.5, 0], [1, 0], [1, 0.5], [1, 1], [0.5, 1], [0, 1], [0, 0.5]];
const HANDLE_CURSOR = (hx: number, hy: number) =>
  hx === 0.5 ? "ns-resize" : hy === 0.5 ? "ew-resize" : hx === hy ? "nwse-resize" : "nesw-resize";
// 되돌리기 단계 — 획 더함은 마지막 획을 빼고, 바꿈(옮기기·크기)은 이전 목록으로 돌아간다.
type UndoStep = { kind: "add" } | { kind: "change"; before: DrawItem[] };
type RedoStep = { kind: "add"; item: DrawItem } | { kind: "change"; after: DrawItem[] };
const ADD: UndoStep = { kind: "add" };
const inBox = (b: Box, p: { x: number; y: number }, tol: number) =>
  p.x >= b.x - tol && p.x <= b.x + b.w + tol && p.y >= b.y - tol && p.y <= b.y + b.h + tol;
const pickable = (it: DrawItem) => !(it.kind === "pen" && it.erase); // 지우개 획은 보이지 않아 고르지 않는다

interface Options {
  /** 그리는 캔버스 크기(작업 px) — 없으면 아직 못 그린다 */
  src: { w: number; h: number } | null;
  /** 지금 그릴 수 있는가(수정 창의 draw 단계) */
  active: boolean;
  /** 획을 시작하기 직전(수정 창은 재생 중이면 그 자리에 멈춘다). false 를 돌려주면 이 누름은 그리지 않는다(코멘트 그림 12장 한도) */
  onStrokeStart?: () => boolean | void;
}

export function useDrawingInput({ src, active, onStrokeStart }: Options) {
  // ── 주석(펜·도형 → annot 캔버스, 표시 = 전송본) ──
  const [items, setItems] = useState<DrawItem[]>([]);
  // 되돌린 것 — 다시(Ctrl+Shift+Z·Ctrl+Y)가 꺼낸다. 새 획·옮기기를 하거나 전체 지우면 비운다.
  const [redo, setRedo] = useState<RedoStep[]>([]);
  // 되돌리기 단계 — 비어 있으면(다른 장에서 온 획) 전처럼 마지막 획을 뺀다.
  const [steps, setSteps] = useState<UndoStep[]>([]);
  const [selected, setSelected] = useState<number[]>([]); // 고른 획 번호(items 안 자리)
  // 복사해 둔 그림(Ctrl+C) — 창 안에만. pasteN = 다음 붙이기를 몇 칸 비켜 놓나(같은 장 1부터, 장을 바꾸면 0 = 같은 자리)
  const clipRef = useRef<DrawItem[]>([]);
  const pasteNRef = useRef(0);
  const undoStroke = () => {
    const step = steps[steps.length - 1];
    setSelected([]);
    if (step?.kind === "change") {
      setRedo([...redo, { kind: "change", after: items }]);
      setItems(step.before);
      setSteps(steps.slice(0, -1));
      return;
    }
    if (!items.length) return;
    setRedo([...redo, { kind: "add", item: items[items.length - 1] }]);
    setItems(items.slice(0, -1));
    setSteps(steps.slice(0, -1));
  };
  const redoStroke = () => {
    const r = redo[redo.length - 1];
    if (!r) return;
    setSelected([]);
    if (r.kind === "change") {
      setSteps([...steps, { kind: "change", before: items }]);
      setItems(r.after);
    } else {
      setSteps([...steps, ADD]);
      setItems([...items, r.item]);
    }
    setRedo(redo.slice(0, -1));
  };
  const clearStrokes = () => {
    setItems([]);
    setRedo([]);
    setSteps([]);
    setSelected([]);
  };
  // 고른 것 지우기(Delete, Jay 12-10) — 되돌리기 한 단계. 고른 것이 없으면 false(키를 그대로 흘린다)
  const deleteSelected = () => {
    if (!selected.length) return false;
    setSteps([...steps, { kind: "change", before: items }]);
    setItems(items.filter((_, i) => !selected.includes(i)));
    setRedo([]);
    setSelected([]);
    return true;
  };
  // 다 지운 뒤에도 지우기를 되돌릴 수 있게 — 단계가 남아 있으면 되돌리기 단추를 켠다
  const canUndo = items.length > 0 || steps.length > 0;
  // 밖(프레임 장 바꾸기)에서 획을 바꿀 때 — 되돌리기 단계·고른 것은 그 장의 것이 아니니 비운다
  const loadItems = (list: DrawItem[]) => {
    setItems(list);
    setSteps([]);
    setSelected([]);
    pasteNRef.current = 0;
  };
  // 도구·색은 마지막 사용값을 기억 — 프라이빗 모드 등 스토리지 차단 환경에서도 크래시 없이 기본값.
  const [tool, setTool] = useState<DrawTool>(() => {
    try {
      const saved = localStorage.getItem(LS_TOOL);
      if (saved === "select" || saved === "pen" || saved === "erase" || saved === "shape" || saved === "text") return saved;
    } catch {
      /* 스토리지 차단 — 기본값 사용 */
    }
    return "pen";
  });
  const [shapeKind, setShapeKind] = useState<ShapeKind>("rect");
  const [color, setColor] = useState<string>(() => {
    try {
      const saved = localStorage.getItem(LS_COLOR);
      if (saved && COLORS.includes(saved)) return saved;
    } catch {
      /* 스토리지 차단 — 기본값 사용 */
    }
    return DEFAULT_COLOR;
  });
  useEffect(() => {
    try {
      localStorage.setItem(LS_TOOL, tool);
      localStorage.setItem(LS_COLOR, color);
    } catch {
      /* 유지 저장만 건너뛴다 */
    }
  }, [tool, color]);
  const [brushSize, setBrushSize] = useState(5); // 작업 해상도 px — 기본 5(Jay 12-10, 옛 18)
  // 굵기 숫자칸에 치는 중인 글자 — null 이면 brushSize 를 보인다. Enter·바깥 누름에 4~120 으로 맞춰 적용.
  const [sizeText, setSizeText] = useState<string | null>(null);
  const applySizeText = () => {
    if (sizeText === null) return;
    const n = Math.round(Number(sizeText));
    if (sizeText.trim() && Number.isFinite(n)) setBrushSize(Math.min(120, Math.max(4, n)));
    setSizeText(null);
  };
  // 색 창 — 도구 캡슐 바깥을 누르면 닫힌다
  const [colorOpen, setColorOpen] = useState(false);
  const dockRef = useRef<HTMLDivElement>(null);
  useOutsideMouseDown(dockRef, () => setColorOpen(false), colorOpen);
  const annotRef = useRef<HTMLCanvasElement | null>(null);
  const liveRef = useRef<PenStroke | ShapeItem | null>(null);
  // 쓰는 중인 글자 — at = 누른 자리(작업 px), left·top = 무대 상자 기준 화면 px, scale = 화면 px / 작업 px.
  // 확정·취소는 ref 로 먼저 비운다 — 같은 누름에서 pointerdown 과 blur 가 함께 확정해 글자가 두 번 들어가지 않게.
  const [textDraft, setTextDraft] = useState<null | { at: { x: number; y: number }; left: number; top: number; scale: number; text: string }>(null);
  const textDraftRef = useRef(textDraft);
  textDraftRef.current = textDraft;
  const commitText = () => {
    const draft = textDraftRef.current;
    if (!draft) return;
    textDraftRef.current = null;
    setTextDraft(null);
    const text = draft.text.trim();
    if (!text) return;
    setItems((prev) => [...prev, { kind: "text", text, color, size: textPx(brushSize), at: draft.at }]);
    setSteps((prev) => [...prev, ADD]);
    setRedo([]);
  };
  const cancelText = () => {
    textDraftRef.current = null;
    setTextDraft(null);
  };

  const renderAll = (list: DrawItem[], live?: DrawItem | null) => {
    const cv = annotRef.current;
    const ctx = cv?.getContext("2d");
    if (!cv || !ctx) return;
    ctx.save();
    ctx.clearRect(0, 0, cv.width, cv.height);
    for (const it of list) drawItem(ctx, it);
    if (live) drawItem(ctx, live);
    ctx.restore();
  };
  useEffect(() => {
    if (active) renderAll(items);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, items, src]);

  const activePointerRef = useRef<number | null>(null); // 멀티 포인터 혼선 방지 — 첫 포인터만
  // 브러시 크기 커서 미리보기 — 실제 칠해질 지름의 원을 포인터에 따라 표시(상태 없이
  // ref 직접 갱신: mousemove 마다 리렌더 없이). 도형 도구는 crosshair 만 쓰므로 숨긴다.
  const cursorRef = useRef<HTMLDivElement | null>(null);
  const cursorPosRef = useRef<{ x: number; y: number } | null>(null); // 무대 상자 기준 px
  const updateCursor = () => {
    const el = cursorRef.current;
    if (!el) return;
    const annot = annotRef.current;
    const pos = cursorPosRef.current;
    if (!pos || !annot || !src || !active || tool === "shape" || tool === "text" || tool === "select") {
      el.style.display = "none";
      return;
    }
    const rect = annot.getBoundingClientRect();
    if (!rect.width) return;
    const d = brushSize * (rect.width / src.w); // 작업 px → 화면 px
    el.style.display = "block";
    el.style.left = `${pos.x}px`;
    el.style.top = `${pos.y}px`;
    el.style.width = `${d}px`;
    el.style.height = `${d}px`;
    el.classList.toggle("erase", tool === "erase");
    el.style.borderColor = tool === "erase" ? "" : color; // erase 는 클래스(흰 점선)가 결정
  };
  const trackCursor = (e: React.PointerEvent) => {
    const annot = annotRef.current;
    if (!annot) return;
    const rect = annot.getBoundingClientRect();
    cursorPosRef.current = { x: e.clientX - rect.left, y: e.clientY - rect.top };
    updateCursor();
  };
  useEffect(() => {
    updateCursor(); // [ ] 크기·도구·색 변경 시 제자리에서 즉시 반영
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [brushSize, tool, color, active]);
  const toWork = (e: React.PointerEvent) => {
    const annot = annotRef.current;
    if (!annot || !src) return null;
    const rect = annot.getBoundingClientRect();
    if (!rect.width || !rect.height) return null;
    return {
      x: ((e.clientX - rect.left) / rect.width) * src.w,
      y: ((e.clientY - rect.top) / rect.height) * src.h,
    };
  };
  // ── 선택(Jay 12-10) — 끄는 동안은 items 를 두고 미리 그린 목록(preview)만 보이다가 손을 떼면 한 번에 바꾼다 ──
  const [marquee, setMarquee] = useState<Box | null>(null); // 끌어 고르는 사각형(작업 px)
  const [liveBox, setLiveBox] = useState<Box | null>(null); // 옮기는·키우는 동안의 선택 상자
  const selDragRef = useRef<null | {
    mode: "move" | "size" | "marquee"; from: { x: number; y: number }; box: Box | null;
    hx: number; hy: number; base: number[]; preview: DrawItem[] | null;
  }>(null);
  const measure = (text: string, px: number) => {
    const ctx = annotRef.current?.getContext("2d");
    if (!ctx) return text.length * px;
    ctx.save();
    ctx.font = TEXT_FONT.replace("{px}", String(px));
    const w = ctx.measureText(text).width;
    ctx.restore();
    return w;
  };
  const boxOf = (list: DrawItem[], idx: number[]) => unionBox(idx.filter((i) => list[i]).map((i) => itemBox(list[i], measure)));
  const selBox = liveBox ?? (selected.length ? boxOf(items, selected) : null);
  const workPerPx = () => {
    const rect = annotRef.current?.getBoundingClientRect();
    return rect?.width && src ? src.w / rect.width : 1;
  };
  // 누른 자리가 무엇인가 — 손잡이 > 그린 것(위에 그린 것부터) > 선택 상자 안 빈 곳 > 빈 곳
  const selectTarget = (p: { x: number; y: number }) => {
    const tol = 7 * workPerPx();
    const box = selected.length ? boxOf(items, selected) : null;
    // 가장 가까운 손잡이 — 작은 상자는 모서리·변 손잡이가 겹쳐 먼저 찾은 쪽(변)이 모서리를 가로챘다
    let handle: [number, number] | null = null;
    let best = Infinity;
    if (box) for (const [hx, hy] of SELECT_HANDLES) {
      const dx = Math.abs(p.x - (box.x + hx * box.w)), dy = Math.abs(p.y - (box.y + hy * box.h));
      if (dx <= tol && dy <= tol && dx + dy < best) { best = dx + dy; handle = [hx, hy]; }
    }
    if (handle) return { kind: "handle" as const, hx: handle[0], hy: handle[1] };
    for (let i = items.length - 1; i >= 0; i--) if (pickable(items[i]) && inBox(itemBox(items[i], measure), p, tol)) return { kind: "item" as const, index: i };
    if (box && inBox(box, p, 0)) return { kind: "inside" as const };
    return { kind: "empty" as const };
  };
  const startSelect = (e: React.PointerEvent, p: { x: number; y: number }) => {
    const target = selectTarget(p);
    let base = selected;
    let mode: "move" | "size" | "marquee" = "move";
    if (target.kind === "handle") mode = "size";
    else if (target.kind === "item") {
      base = e.shiftKey ? [...new Set([...selected, target.index])] : selected.includes(target.index) ? selected : [target.index];
      setSelected(base);
    } else if (target.kind === "empty") {
      mode = "marquee";
      base = e.shiftKey ? selected : [];
      setSelected(base);
      setMarquee({ x: p.x, y: p.y, w: 0, h: 0 });
    }
    selDragRef.current = {
      mode, from: p, box: mode === "marquee" ? null : boxOf(items, base),
      hx: target.kind === "handle" ? target.hx : 0, hy: target.kind === "handle" ? target.hy : 0, base, preview: null,
    };
  };
  const dragSelect = (p: { x: number; y: number }, keepRatio = false, fromCenter = false) => {
    const d = selDragRef.current!;
    if (d.mode === "marquee") {
      const m = { x: Math.min(d.from.x, p.x), y: Math.min(d.from.y, p.y), w: Math.abs(p.x - d.from.x), h: Math.abs(p.y - d.from.y) };
      setMarquee(m);
      const hit = items.flatMap((it, i) => {
        const b = itemBox(it, measure);
        return pickable(it) && b.x < m.x + m.w && b.x + b.w > m.x && b.y < m.y + m.h && b.y + b.h > m.y ? [i] : [];
      });
      setSelected([...new Set([...d.base, ...hit])]);
      return;
    }
    const b = d.box;
    if (!b) return;
    let f = (q: { x: number; y: number }) => ({ x: q.x + p.x - d.from.x, y: q.y + p.y - d.from.y });
    let sy = 1;
    if (d.mode === "size") {
      // 맞은편 손잡이(Alt = 가운데, Jay 12-10)를 붙박고 늘린다 — 뒤집히지 않게 아주 작게까지만
      const ax = b.x + (fromCenter ? 0.5 : 1 - d.hx) * b.w, ay = b.y + (fromCenter ? 0.5 : 1 - d.hy) * b.h;
      const bw = fromCenter ? b.w / 2 : b.w, bh = fromCenter ? b.h / 2 : b.h;
      let sx = d.hx === 0.5 ? 1 : Math.max(0.05, (d.hx === 1 ? p.x - ax : ax - p.x) / bw);
      sy = d.hy === 0.5 ? 1 : Math.max(0.05, (d.hy === 1 ? p.y - ay : ay - p.y) / bh);
      // Shift = 비율 그대로(변은 끈 축의 배율을 다른 축에도), 그냥 끌면 가로·세로 따로(Jay 12-10 A안)
      if (keepRatio) sx = sy = d.hx === 0.5 ? sy : d.hy === 0.5 ? sx : Math.max(sx, sy);
      const kx = sx, ky = sy;
      f = (q) => ({ x: ax + (q.x - ax) * kx, y: ay + (q.y - ay) * ky });
    }
    d.preview = items.map((it, i) => (d.base.includes(i) ? mapItem(it, f, sy) : it));
    renderAll(d.preview);
    setLiveBox(boxOf(d.preview, d.base));
  };
  const endSelect = (commit: boolean) => {
    const d = selDragRef.current;
    selDragRef.current = null;
    setMarquee(null);
    setLiveBox(null);
    if (commit && d?.preview) {
      setSteps([...steps, { kind: "change", before: items }]);
      setItems(d.preview);
      setRedo([]);
    } else renderAll(items);
  };
  // 복사·붙여넣기(Ctrl+C·V, Jay 12-10) — 붙인 것이 골라지고 되돌리기 한 단계. false = 이 창이 키를 받지 않음
  const copySelected = () => {
    if (!selected.length) return false;
    clipRef.current = [...selected].sort((a, b) => a - b).map((i) => items[i]);
    pasteNRef.current = 1;
    return true;
  };
  // 잘라내기(Ctrl+X) = 복사 + 지우기 — 원래 것이 없어졌으니 같은 장에 붙이면 비키지 않고 원래 자리
  const cutSelected = () => {
    if (!copySelected()) return false;
    pasteNRef.current = 0;
    return deleteSelected();
  };
  const pasteClip = () => {
    const clip = clipRef.current;
    if (!clip.length) return false;
    if (!active || onStrokeStart?.() === false) return true; // 영상 재생 중 = 그 자리에 멈추기만(펜과 같다)
    const d = pasteNRef.current++ * 20 * workPerPx(); // 화면 20px 씩 비켜 놓는다
    const added = clip.map((it) => mapItem(it, (q) => ({ x: q.x + d, y: q.y + d })));
    setSteps([...steps, { kind: "change", before: items }]);
    setItems([...items, ...added]);
    setRedo([]);
    setTool("select");
    setSelected(added.map((_, k) => items.length + k));
    return true;
  };
  // 도구를 바꾸면 고른 것을 풀고 캔버스 커서를 도구의 것으로 돌린다
  useEffect(() => {
    if (tool !== "select") {
      setSelected([]);
      if (annotRef.current) annotRef.current.style.cursor = "";
    }
  }, [tool]);
  // 선택 도구에서 Alt(가운데 기준)를 눌렀다 떼면 Windows 브라우저가 메뉴로 초점을 옮긴다 — Alt 하나만 막는다(Alt+다른 키는 그대로)
  useEffect(() => {
    if (!active || tool !== "select") return;
    const stop = (e: KeyboardEvent) => { if (e.key === "Alt") e.preventDefault(); };
    window.addEventListener("keydown", stop);
    window.addEventListener("keyup", stop);
    return () => { window.removeEventListener("keydown", stop); window.removeEventListener("keyup", stop); };
  }, [active, tool]);

  const onPointerDown = (e: React.PointerEvent) => {
    if (!active || activePointerRef.current != null) return;
    const p = toWork(e);
    if (!p) return;
    if (tool === "select") {
      if (!items.length || onStrokeStart?.() === false) return; // 고를 것이 없으면 장도 만들지 않는다
      const activeEl = document.activeElement;
      if (activeEl instanceof HTMLElement && (activeEl.tagName === "TEXTAREA" || activeEl.isContentEditable)) activeEl.blur();
      activePointerRef.current = e.pointerId;
      (e.target as Element).setPointerCapture(e.pointerId);
      startSelect(e, p);
      return;
    }
    if (onStrokeStart?.() === false) return;
    if (tool === "text") {
      // 쓰던 글자가 있으면 먼저 확정(이 누름은 확정만), 없으면 누른 자리에 입력칸을 연다.
      // preventDefault — 뒤따르는 mousedown 이 방금 연 입력칸의 초점을 빼앗지 않게.
      e.preventDefault();
      if (textDraftRef.current) { commitText(); return; }
      const rect = annotRef.current!.getBoundingClientRect();
      setTextDraft({ at: p, left: e.clientX - rect.left, top: e.clientY - rect.top, scale: rect.width / (src?.w || 1), text: "" });
      return;
    }
    // 캔버스에 그리기 시작 = 그리기 모드 복귀 — 프롬프트 포커스를 풀어 단축키([ ]·D·E·R·
    // Ctrl+Z)가 돌아오게 한다(입력은 프롬프트를 다시 클릭해야 재개).
    const activeEl = document.activeElement;
    if (activeEl instanceof HTMLElement && (activeEl.tagName === "TEXTAREA" || activeEl.isContentEditable)) activeEl.blur();
    activePointerRef.current = e.pointerId;
    (e.target as Element).setPointerCapture(e.pointerId);
    liveRef.current =
      tool === "shape"
        ? { kind: "shape", shape: shapeKind, color, size: brushSize, from: p, to: p }
        : { kind: "pen", erase: tool === "erase", color, size: brushSize, points: [p] };
    renderAll(items, liveRef.current);
  };
  const onPointerMove = (e: React.PointerEvent) => {
    trackCursor(e); // 그리는 중이 아니어도 커서 원은 따라온다
    if (tool === "select") {
      const p = toWork(e);
      if (!p) return;
      if (selDragRef.current) {
        if (e.pointerId === activePointerRef.current) dragSelect(p, e.shiftKey, e.altKey);
        return;
      }
      const target = active ? selectTarget(p) : { kind: "empty" as const };
      if (annotRef.current) annotRef.current.style.cursor = target.kind === "handle" ? HANDLE_CURSOR(target.hx, target.hy)
        : target.kind === "inside" || (target.kind === "item" && selected.includes(target.index)) ? "move"
        : target.kind === "item" ? "pointer" : "";
      return;
    }
    const live = liveRef.current;
    if (!live || e.pointerId !== activePointerRef.current) return;
    const p = toWork(e);
    if (!p) return;
    if (live.kind === "pen") live.points.push(p);
    else live.to = p;
    renderAll(items, live);
  };
  const onPointerLeave = () => {
    cursorPosRef.current = null;
    updateCursor();
  };
  const endStroke = (e: React.PointerEvent) => {
    if (e.pointerId !== activePointerRef.current) return;
    activePointerRef.current = null;
    if (selDragRef.current) { endSelect(true); return; }
    const live = liveRef.current;
    if (!live) return;
    liveRef.current = null;
    // 도형은 드래그 없이 클릭만 한 것(크기 0)이면 버린다 — 보이지 않는 잉크 방지.
    if (live.kind === "shape" && Math.hypot(live.to.x - live.from.x, live.to.y - live.from.y) < 3) {
      renderAll(items);
      return;
    }
    setItems((prev) => [...prev, live]);
    setSteps((prev) => [...prev, ADD]);
    setRedo([]);
  };
  // 취소 경로(pointercancel·capture 강탈)는 그리다 만 것을 커밋하지 않고 버린다 —
  // 특히 중단된 도형이 엉뚱한 크기로 남는 것 방지(코덱스 WARN). 정상 pointerup 뒤에
  // 오는 lostpointercapture 는 activePointerRef 가 이미 null 이라 no-op.
  const cancelStroke = (e: React.PointerEvent) => {
    if (e.pointerId !== activePointerRef.current) return;
    activePointerRef.current = null;
    if (selDragRef.current) { endSelect(false); return; }
    liveRef.current = null;
    renderAll(items);
  };

  return {
    items, setItems: loadItems, redo, setRedo, undoStroke, redoStroke, clearStrokes,
    src, selected, setSelected, selBox, marquee, deleteSelected, canUndo, copySelected, cutSelected, pasteClip,
    tool, setTool, shapeKind, setShapeKind, color, setColor, brushSize, setBrushSize,
    sizeText, setSizeText, applySizeText, colorOpen, setColorOpen, dockRef,
    annotRef, cursorRef, textDraft, setTextDraft, textDraftRef, commitText, cancelText,
    renderAll, trackCursor, onPointerDown, onPointerMove, onPointerLeave, endStroke, cancelStroke,
  };
}

export type DrawingInput = ReturnType<typeof useDrawingInput>;
