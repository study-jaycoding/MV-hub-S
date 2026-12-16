import type { MovePreviewSource } from "../features/canvas/api";
import { useCallback, useEffect, useLayoutEffect, useRef, useMemo, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent, type RefObject } from "react";
import { createUnifiedBoardStore, createUnifiedStack } from "./unifiedBoardStore";
import { flushSync } from "react-dom";
import { STORAGE_KEYS } from "./storageKeys";
import { clearUnifiedDiagnostics, clearUnifiedMark, claimUnifiedPress, focusUnifiedTarget, forwardUnifiedMouse, unifiedMark, unifiedMeasure, type UnifiedPress, type UnifiedProbe } from "./unifiedBoardInput";
import type { UnifiedHit } from "./unifiedBoardGeometry";
export type { UnifiedHit } from "./unifiedBoardGeometry";

export function unifiedBoardEnabled(): boolean {
  try { return localStorage.getItem(STORAGE_KEYS.canvasUnifiedBoard) === "1"; } catch { return false; }
}

export interface UnifiedBox {
  id: string; x: number; y: number; w: number; h: number; z: number;
  surface?: readonly Pick<UnifiedBox, "x" | "y" | "w" | "h">[];
  paint?: readonly Pick<UnifiedBox, "x" | "y" | "w" | "h">[];
  hoverPaint?: readonly Pick<UnifiedBox, "x" | "y" | "w" | "h">[];
}
const HOVER_LIMIT = 8;
const emptyStack: ReturnType<typeof createUnifiedStack> = Object.assign(() => new Set<string>(), { update() {} });
const sameIds = (a: ReadonlySet<string>, b: ReadonlySet<string>) => a.size === b.size && [...a].every(id => b.has(id));

/** 뒤 카드를 DOM 으로 올리면 겹치는 앞 카드도 올린다. 연쇄 겹침까지, 선택 여부와 무관하게. */
export function unifiedStack(boxes: readonly UnifiedBox[], seeds: ReadonlySet<string>): Set<string> {
  return createUnifiedStack(boxes)(seeds);
}

export function reconcileUnifiedCards(boxes: readonly UnifiedBox[], previous: ReadonlySet<string>, reasons: ReadonlySet<string>, ready: (id: string) => boolean): Set<string> {
  const keep = new Set(reasons);
  for (const id of previous) if (!ready(id)) keep.add(id);
  return unifiedStack(boxes, keep);
}

interface Options {
  enabled: boolean;
  sceneId: string;
  model: unknown;
  boxes: readonly UnifiedBox[];
  moveBoxes?: MovePreviewSource<readonly UnifiedBox[]>;
  pinned: ReadonlySet<string>;
  boardRef: RefObject<HTMLDivElement | null>;
  hit: (x: number, y: number) => UnifiedHit | null;
  blocked: () => boolean;
  popupOpen: () => boolean;
  startGeometry: (hit: UnifiedHit, event: ReactMouseEvent, target: HTMLElement) => void;
  cancelGesture: () => boolean | void;
  gpuBody?: (hit: UnifiedHit, event: Pick<ReactMouseEvent, "clientX" | "clientY" | "target">) => readonly string[] | null;
  startBody?: (id: string, event: ReactMouseEvent) => void;
}

export function useUnifiedBoard(options: Options) {
  const latest = useRef(options); latest.current = options;
  const state = useRef({
    sceneId: options.sceneId, generation: 0, sequence: 0, hover: null as string | null,
    composition: null as string | null, popup: null as string | null, scroll: new Set<string>(),
    press: null as UnifiedPress | null, hit: null as UnifiedHit | null, forwarding: false,
    ready: (_id: string): boolean => false, readyModel: null as unknown, force: null as string | null, raf: 0, releaseTimer: 0, group: false, groupBlocked: false, moving: new Set<string>(),
    previewOrder: null as ReadonlyMap<string, number> | null,
  });
  const diagnostics = options.enabled && window.__mvhubUnifiedDiagnostics === true;
  const probe = useMemo<UnifiedProbe | undefined>(() => diagnostics ? { liveCount: 0, hiddenCount: 0, native: 0, forwarded: 0, geometry: 0, duplicates: 0, liveIds: [], gpuBody: 0, gpuMoves: 0, sceneBuilds: 0, sceneUploads: 0,
    lineUploads: 0, lineUploadBytes: 0, dotUploads: 0, dotUploadBytes: 0, groupWrites: 0, selectionPreviewWrites: 0 } : undefined, [diagnostics]);
  const store = useMemo(createUnifiedBoardStore, []);
  const members = useRef<{ sceneId: string; ids: Set<string> } | null>(null);
  if (!members.current || members.current.sceneId !== options.sceneId || members.current.ids.size !== options.boxes.length || options.boxes.some(box => !members.current!.ids.has(box.id)))
    members.current = { sceneId: options.sceneId, ids: new Set(options.boxes.map(box => box.id)) };
  const stack = useMemo(() => options.enabled ? createUnifiedStack(options.boxes) : emptyStack, [members.current, options.enabled]);
  stack.update(options.moveBoxes?.getSnapshot() ?? options.boxes, state.current.previewOrder);
  const stackRef = useRef(stack); stackRef.current = stack;
  const mountedRef = useRef<ReadonlySet<string>>(new Set());
  const cardAt = (target: EventTarget | null) => target instanceof Element ? target.closest<HTMLElement>(".scene-card[data-id]")?.dataset.id ?? null : null;

  const reconcile = useCallback(() => {
    const o = latest.current, s = state.current;
    if (!o.enabled) return;
    const reasons = new Set(o.pinned);
    if (s.force) reasons.add(s.force);
    if (s.press && s.hit?.part !== "edge" && !s.press.cancelled && !s.press.gpuBody) reasons.add(s.press.cardId);
    if (s.composition) reasons.add(s.composition);
    const focused = cardAt(document.activeElement);
    if (focused) reasons.add(focused);
    if (s.popup && o.popupOpen()) reasons.add(s.popup);
    else if (!s.press) s.popup = null; // 누름이 열 창은 click 뒤에야 보일 수 있다
    for (const id of s.scroll) {
      if (members.current?.ids.has(id)) reasons.add(id);
      else s.scroll.delete(id);
    }
    // 카드가 직접 연 작은 창도 보존한다(포털 밖 리스트·Comfy 파라미터·태그 창).
    o.boardRef.current?.querySelectorAll('.scene-card [role="dialog"], .scene-card .scene-tagpop, .scene-card .scene-listfloat, .scene-card .scene-textfloat').forEach(el => {
      const id = cardAt(el); if (id) reasons.add(id);
    });
    // 새 유지 카드가 이동 대상의 앞/뒤 겹침 연쇄에 닿을 때만 버린다. 먼 실행 카드는 끌기를 막지 않는다.
    const touchesMove = (s.press?.gpuBody || s.group) && reasons.size && (
      [...stackRef.current(reasons)].some(id => s.moving.has(id)) || [...stackRef.current(s.moving)].some(id => reasons.has(id)));
    if ((s.press?.gpuBody || s.group) && (touchesMove || o.popupOpen())) {
      if (s.press) { s.press.cancelled = true; s.press = null; }
      s.group = false; s.hover = null; s.moving.clear();
      o.cancelGesture();
    }
    if (s.press?.retainBody) reasons.add(s.press.cardId);
    for (const id of mountedRef.current) if (!reasons.has(id) && !(s.readyModel === o.model && s.ready(id))) reasons.add(id);
    const next = stackRef.current(reasons, s.hover);
    if (s.hover && !s.press?.gpuBody && !s.group && !next.has(s.hover)) {
      const hovered = stackRef.current(new Set([s.hover]), s.hover, HOVER_LIMIT);
      if (hovered.size <= HOVER_LIMIT) hovered.forEach(id => next.add(id));
      else if (probe) clearUnifiedMark("hover-start");
    }
    if (!sameIds(next, mountedRef.current)) {
      if (probe && [...next].some(id => !mountedRef.current.has(id))) unifiedMark("attach-start");
      if (probe && [...mountedRef.current].some(id => !next.has(id))) unifiedMark("detach-start");
      mountedRef.current = next;
      store.publish(next);
    }
  }, [store, probe]);

  useLayoutEffect(() => options.moveBoxes?.subscribe(() => {
    const boxes = latest.current.moveBoxes?.getSnapshot();
    const s = state.current;
    stackRef.current.update(boxes ?? latest.current.boxes, s.previewOrder);
    if (boxes && s.press?.retainBody) {
      s.press.retainBody = false; s.hover = null; s.popup = null;
      // 첫 이동 상태와 DOM/GPU 교체를 같은 커밋으로 묶어 표시 계산을 중간에 다시 시작하지 않는다.
      reconcile();
    }
  }), [options.moveBoxes, reconcile]);

  const schedule = useCallback(() => {
    if (state.current.raf || !latest.current.enabled) return;
    state.current.raf = requestAnimationFrame(() => { state.current.raf = 0; reconcile(); });
  }, [reconcile]);

  const hover = useCallback((id: string | null) => {
    if (!latest.current.enabled || state.current.press?.gpuBody || state.current.group || state.current.previewOrder) return;
    if (state.current.hover === id) return;
    state.current.hover = id;
    if (id && probe) unifiedMark("hover-start");
    schedule();
  }, [schedule, probe]);

  const onAtlasFrame = useCallback((sceneId: string, model: unknown, ready: (id: string) => boolean) => {
    const o = latest.current;
    if (!o.enabled || o.sceneId !== sceneId || o.model !== model) return;
    state.current.ready = ready; state.current.readyModel = model;
    reconcile();
  }, [reconcile]);

  const cancel = useCallback(() => {
    const s = state.current;
    if (s.press) s.press.cancelled = true;
    s.press = null; s.hit = null; s.hover = null; s.composition = null; s.group = false; s.moving.clear();
    clearTimeout(s.releaseTimer);
    schedule();
  }, [schedule]);

  useLayoutEffect(() => {
    const s = state.current;
    if (s.sceneId !== options.sceneId || (!options.enabled && (mountedRef.current.size > 0 || s.press || s.hover || s.group || s.previewOrder))) {
      s.generation++; s.sceneId = options.sceneId;
      s.press = null; s.hit = null; s.hover = null; s.composition = null; s.popup = null; s.scroll.clear(); s.group = false; s.moving.clear(); s.previewOrder = null;
      s.readyModel = null; mountedRef.current = new Set(); store.publish(mountedRef.current);
    }
    if (options.enabled) reconcile();
  }, [options.sceneId, options.enabled, options.model, options.boxes, options.pinned, reconcile, store]);

  const committed = useCallback(() => {
    if (!latest.current.enabled || !probe) return;
    const mounted = store.getSnapshot(), p = probe;
    p.liveCount = mounted.size; p.hiddenCount = mounted.size; p.liveIds = [...mounted];
    unifiedMeasure("attach", "attach-start"); unifiedMeasure("detach", "detach-start");
    if (state.current.hover && mounted.has(state.current.hover)) unifiedMeasure("hover-visible", "hover-start");
  }, [store, probe]);

  useEffect(() => {
    if (!options.enabled) return;
    if (probe) window.__mvhubUnifiedProbe = probe;
    const board = options.boardRef.current;
    const onFocus = () => schedule();
    const onCompositionStart = (e: Event) => { state.current.composition = cardAt(e.target); schedule(); };
    const onCompositionEnd = () => { state.current.composition = null; schedule(); };
    const trackScroll = (el: HTMLElement) => {
      const id = cardAt(el);
      if (!id) return;
      if (el.scrollTop || el.scrollLeft) state.current.scroll.add(id); else state.current.scroll.delete(id);
      schedule();
    };
    const onScroll = (e: Event) => trackScroll(e.target as HTMLElement);
    const wheel = (e: WheelEvent) => {
      if (state.current.press?.gpuBody || state.current.group) return;
      if (e.target instanceof Element && e.target.closest('.scene-card, .comfy-inside, .scene-minimap, .scene-minimap-zoom, .scene-tool-rail, .scene-object-toolbar, [role="dialog"]')) return;
      const hit = latest.current.hit(e.clientX, e.clientY);
      if (!hit || hit.part === "edge" || mountedRef.current.has(hit.id)) return;
      state.current.hover = hit.id;
      state.current.force = hit.id;
      try { flushSync(reconcile); } finally { state.current.force = null; }
      for (let el = document.elementFromPoint(e.clientX, e.clientY) as HTMLElement | null; el && el !== board; el = el.parentElement) {
        const css = getComputedStyle(el);
        if ((css.overflowY === "auto" || css.overflowY === "scroll") && el.scrollHeight > el.clientHeight) {
          e.preventDefault(); e.stopImmediatePropagation();
          el.scrollBy({ top: e.deltaY });
          trackScroll(el); return;
        }
      }
    };
    const end = () => {
      // click 은 mouseup 다음 같은 작업에 온다. 그때까지 기록을 둔다.
      clearTimeout(state.current.releaseTimer);
      state.current.releaseTimer = window.setTimeout(() => { state.current.press = null; state.current.hit = null; if (!state.current.group) state.current.moving.clear(); schedule(); }, 0);
    };
    const move = (e: MouseEvent) => {
      const press = state.current.press;
      if (press && !e.buttons) { cancel(); return; }
      if (press && Math.hypot(e.clientX - press.x, e.clientY - press.y) > 4) press.clicked = true; // 끌기 뒤 단추 실행 금지
    };
    const abort = (event?: Event) => {
      if (event && "pointerId" in event && state.current.press && event.pointerId !== state.current.press.pointerId) return;
      // DOM Esc·pointercancel은 기존 세션에, 모든 blur는 기존 끌기의 마지막 걸음 확정에 맡긴다.
      const s = state.current;
      const cancelled = event?.type !== "blur" && (s.press?.gpuBody || s.group) ? latest.current.cancelGesture() : false;
      cancel();
      return cancelled;
    };
    const key = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      const body = state.current.press?.gpuBody || state.current.group;
      // GPU 끌기를 이미 취소했다. 같은 Esc가 판의 선택까지 비우지 않게 한다(DOM 끌기와 같은 끝).
      if (abort() && body) { e.preventDefault(); e.stopImmediatePropagation(); }
    };
    board?.addEventListener("focusin", onFocus); board?.addEventListener("focusout", onFocus);
    board?.addEventListener("compositionstart", onCompositionStart); board?.addEventListener("compositionend", onCompositionEnd);
    board?.addEventListener("scroll", onScroll, true);
    board?.addEventListener("wheel", wheel, { capture: true, passive: false });
    window.addEventListener("mouseup", end); window.addEventListener("mousemove", move, true);
    window.addEventListener("blur", abort); window.addEventListener("pointercancel", abort);
    window.addEventListener("lostpointercapture", end); window.addEventListener("keydown", key, true);
    return () => {
      board?.removeEventListener("focusin", onFocus); board?.removeEventListener("focusout", onFocus);
      board?.removeEventListener("compositionstart", onCompositionStart); board?.removeEventListener("compositionend", onCompositionEnd);
      board?.removeEventListener("scroll", onScroll, true);
      board?.removeEventListener("wheel", wheel, true);
      window.removeEventListener("mouseup", end); window.removeEventListener("mousemove", move, true);
      window.removeEventListener("blur", abort); window.removeEventListener("pointercancel", abort);
      window.removeEventListener("lostpointercapture", end); window.removeEventListener("keydown", key, true);
      cancelAnimationFrame(state.current.raf); state.current.raf = 0; clearTimeout(state.current.releaseTimer);
      if (probe && window.__mvhubUnifiedProbe === probe) {
        delete window.__mvhubUnifiedProbe;
        clearUnifiedDiagnostics();
      }
    };
  }, [options.enabled, options.boardRef, cancel, schedule, reconcile, probe]);

  const readyBodyTargets = (o: Options, targets: readonly string[] | null | undefined) => {
    const s = state.current;
    return o.startBody && targets?.length && !o.blocked() && !o.pinned.size && !s.composition && !s.scroll.size && !o.popupOpen()
      && !cardAt(document.activeElement) && s.readyModel === o.model
      && !o.boardRef.current?.querySelector('.scene-card [role="dialog"], .scene-card .scene-tagpop, .scene-card .scene-listfloat, .scene-card .scene-textfloat')
      && targets.every(s.ready) && [...mountedRef.current].every(s.ready) ? targets : null;
  };

  const pointerDown = (e: ReactPointerEvent) => {
    const o = latest.current, s = state.current;
    if (o.enabled && e.button === 0 && e.target instanceof Element && e.target.closest('.scene-group-grab, .scene-group-resize, .scene-group-lock-shield')) {
      // 앞 카드 누름 기록은 그룹이 받지 않는다. 초점 정리 전의 유지 이유도 기억한다.
      s.press = null; s.hit = null;
      s.groupBlocked = !!(o.pinned.size || s.composition || s.scroll.size || o.popupOpen() || cardAt(document.activeElement));
      return;
    }
    if (!o.enabled || (e.button !== 0 && e.button !== 2) || e.isPrimary === false || o.blocked() || !(e.target instanceof Element)
      || !o.boardRef.current?.contains(e.target) || e.target.closest('.comfy-inside, [data-comfy-enter], .scene-group-grab, .scene-group-resize, .scene-group-lock-shield, .scene-object-toolbar, .scene-tool-rail, .scene-minimap, .scene-minimap-zoom, [role="dialog"]')) return;
    const id = cardAt(e.target), hit = id ? { id, part: "card" as const } : o.hit(e.clientX, e.clientY);
    if (!hit) return;
    if (e.button === 2) {
      s.press = null; s.hit = null; s.moving.clear(); clearTimeout(s.releaseTimer);
      if (hit.part !== "edge") {
        s.popup = hit.id; s.hover = hit.id; s.force = hit.id;
        try { flushSync(reconcile); } finally { s.force = null; }
      }
      return;
    }
    clearTimeout(s.releaseTimer);
    s.hit = hit; s.popup = hit.part === "edge" ? null : hit.id; s.moving.clear();
    s.press = { cardId: hit.id, generation: s.generation, pointerId: e.pointerId, button: e.button, target: null, route: null,
      delivered: false, x: e.clientX, y: e.clientY, cancelled: false, clicked: false };
    s.hover = hit.part === "edge" ? null : hit.id;
    if (hit.part === "edge") {
      s.press.target = o.boardRef.current;
      return;
    }
    const mark = probe ? `press-${s.generation}-${++s.sequence}` : null;
    if (mark) unifiedMark(mark);
    const targets = hit.part === "card" && o.startBody ? o.gpuBody?.(hit, e) : null;
    if (targets && id === hit.id && targets.length === 1 && targets[0] === hit.id && mountedRef.current.has(hit.id)) {
      // DOM을 유지하는 예약은 보호 검사를 중복하지 않는다. 실제 넘겨받을 mousedown에서 검사한다.
      s.press.pendingGpuBody = true;
    } else if (targets && readyBodyTargets(o, targets)
      // 작은 선택도 누름 순간 새 DOM을 붙여야 하면 GPU 그림으로 움직인다.
      && (targets.some(id => !mountedRef.current.has(id))
        || stackRef.current(new Set(targets), hit.id, HOVER_LIMIT).size > HOVER_LIMIT)) {
      s.press.gpuBody = true; s.hover = null; s.popup = null; s.moving = new Set(targets);
      if (mountedRef.current.size) flushSync(reconcile);
    }
    // flushSync 는 DOM 준비에만. 명령·끌기·입력은 아래 mousedown 의 한 경로가 한다.
    if (!s.press.gpuBody && !mountedRef.current.has(hit.id)) flushSync(reconcile);
    const target = s.press.gpuBody ? null : id ? e.target : document.elementFromPoint(e.clientX, e.clientY);
    if (target instanceof HTMLElement && cardAt(target) === hit.id) s.press.target = target;
    else if (hit.part !== "card") s.press.target = [...o.boardRef.current.querySelectorAll<HTMLElement>('.scene-card[data-id]')].find(el => el.dataset.id === hit.id) ?? null;
    const press = s.press;
    if (mark) requestAnimationFrame(() => {
      if (!press.cancelled && press.generation === s.generation && press.delivered) unifiedMeasure("press-frame", mark);
      else clearUnifiedMark(mark);
    });
  };

  const mouseDown = (e: ReactMouseEvent): boolean => {
    const o = latest.current, s = state.current, p = s.press;
    if (!o.enabled || s.forwarding || !p || p.button !== e.button) return false;
    if (p.generation !== s.generation || p.cancelled) return false;
    let pendingTargets: readonly string[] | null = null;
    if (p.pendingGpuBody) {
      p.pendingGpuBody = false;
      const targets = cardAt(e.target) === p.cardId && o.boardRef.current?.contains(e.target as Node)
        ? readyBodyTargets(o, o.gpuBody?.({ id: p.cardId, part: "card" }, e)) : null;
      if (targets?.length === 1 && targets[0] === p.cardId) {
        pendingTargets = targets;
      }
    }
    if (p.gpuBody || pendingTargets) {
      e.preventDefault(); e.stopPropagation();
      if (claimUnifiedPress(p, s.generation, "geometry", probe)) {
        if (pendingTargets) {
          p.gpuBody = true; p.retainBody = true; s.moving = new Set(pendingTargets);
        }
        if (probe) probe.gpuBody = (probe.gpuBody ?? 0) + 1;
        o.startBody?.(p.cardId, e);
      }
      return true;
    }
    if (cardAt(e.target) === p.cardId) {
      p.target = e.target as HTMLElement;
      if (!claimUnifiedPress(p, s.generation, "native", probe)) { e.preventDefault(); e.stopPropagation(); return true; }
      return false;
    }
    const target = p.target;
    if (!target?.isConnected) { cancel(); return false; }
    const geometry = s.hit?.part !== "card" || target.matches('.scene-card, .scene-node-body');
    if (!claimUnifiedPress(p, s.generation, geometry ? "geometry" : "forwarded", probe)) { e.stopPropagation(); return true; }
    e.preventDefault(); e.stopPropagation();
    if (geometry && s.hit) o.startGeometry(s.hit, e, target);
    else {
      s.forwarding = true;
      try { if (forwardUnifiedMouse(target, e.nativeEvent)) focusUnifiedTarget(target, e.clientX, e.clientY); }
      finally { s.forwarding = false; }
    }
    return true;
  };

  const click = (e: ReactMouseEvent): boolean => {
    const s = state.current, p = s.press;
    if (!latest.current.enabled || s.forwarding || !p || e.detail === 0 || p.generation !== s.generation || p.cancelled) return false;
    if (p.gpuBody) {
      if (p.retainBody && e.type === "dblclick" && cardAt(e.target) === p.cardId) return false;
      if (e.type === "dblclick") {
        s.force = p.cardId;
        try { flushSync(reconcile); } finally { s.force = null; }
        const target = document.elementFromPoint(e.clientX, e.clientY);
        if (target instanceof HTMLElement && cardAt(target) === p.cardId) {
          s.forwarding = true;
          try { forwardUnifiedMouse(target, e.nativeEvent); } finally { s.forwarding = false; }
        }
      }
      e.preventDefault(); e.stopPropagation(); return true;
    }
    if (p.clicked && e.type === "click") { e.preventDefault(); e.stopPropagation(); return true; }
    if (e.type === "click") p.clicked = true;
    if (cardAt(e.target) === p.cardId || !p.target?.isConnected) return false;
    const released = document.elementFromPoint(e.clientX, e.clientY);
    const activation = (el: Element) => el.closest('button, a, input, textarea, select, [contenteditable="true"], [role="button"]') ?? el;
    if (!released || activation(released) !== activation(p.target)) return false;
    e.preventDefault(); e.stopPropagation();
    s.forwarding = true;
    try { forwardUnifiedMouse(p.target, e.nativeEvent); } finally { s.forwarding = false; }
    return true;
  };

  const pointerUp = (e: ReactPointerEvent) => {
    if (!latest.current.enabled || !state.current.press || state.current.press.gpuBody || state.current.press.pointerId !== e.pointerId) return;
    const hit = latest.current.hit(e.clientX, e.clientY);
    if (hit && hit.part !== "edge" && !mountedRef.current.has(hit.id)) {
      state.current.hover = hit.id;
      state.current.force = hit.id;
      try { flushSync(reconcile); } finally { state.current.force = null; }
    }
  };

  const contextMenu = (e: ReactMouseEvent): boolean => {
    const o = latest.current, s = state.current;
    if (!o.enabled || s.forwarding || o.blocked() || cardAt(e.target) || !(e.target instanceof Element)
      || !o.boardRef.current?.contains(e.target) || e.target.closest('.comfy-inside, [data-comfy-enter], [role="dialog"], .scene-tool-rail, .scene-object-toolbar, [class*="scene-group-"]')) return false;
    const hit = o.hit(e.clientX, e.clientY);
    if (!hit || hit.part === "edge") return false;
    s.popup = hit.id; s.hover = hit.id; s.force = hit.id;
    try { flushSync(reconcile); } finally { s.force = null; }
    const target = document.elementFromPoint(e.clientX, e.clientY);
    if (!(target instanceof HTMLElement) || cardAt(target) !== hit.id) return false;
    e.preventDefault(); e.stopPropagation(); s.forwarding = true;
    try { forwardUnifiedMouse(target, e.nativeEvent); } finally { s.forwarding = false; }
    return true;
  };

  return { store, committed, get ids() { return store.getSnapshot(); }, hover, onAtlasFrame, pointerDown, pointerUp, mouseDown, click, contextMenu, cancel,
    startBodyMove() {
      const o = latest.current, p = state.current.press;
      if (!p?.retainBody) return true;
      const targets = p.target?.isConnected ? readyBodyTargets(o, o.gpuBody?.({ id: p.cardId, part: "card" },
        { target: p.target, clientX: p.x, clientY: p.y })) : null;
      if (targets?.length === 1 && targets[0] === p.cardId) return true;
      o.cancelGesture(); cancel(); return false;
    },
    preview(order: readonly string[] | null) {
      const s = state.current, o = latest.current;
      s.previewOrder = order ? new Map(order.map((id, i) => [id, i])) : null;
      s.hover = null;
      stackRef.current.update(o.boxes, s.previewOrder);
      reconcile();
    },
    beginGroup(ids: readonly string[]) {
      const o = latest.current, s = state.current;
      const blocked = s.groupBlocked; s.groupBlocked = false;
      if (blocked || o.pinned.size || s.composition || s.scroll.size || o.popupOpen() || cardAt(document.activeElement)
        || o.boardRef.current?.querySelector('.scene-card [role="dialog"], .scene-card .scene-tagpop, .scene-card .scene-listfloat, .scene-card .scene-textfloat')
        || s.readyModel !== o.model || !ids.every(s.ready) || ![...mountedRef.current].every(s.ready)) return false;
      s.group = true; s.hover = null; s.press = null; s.popup = null; s.moving = new Set(ids);
      if (mountedRef.current.size) flushSync(reconcile);
      return true;
    },
    endGroup() { const s = state.current; if (s.group) s.moving.clear(); s.group = false; schedule(); },
    isGpuBody: () => !!state.current.press?.gpuBody || state.current.group, isInteracting: () => !!state.current.press || state.current.group };
}
