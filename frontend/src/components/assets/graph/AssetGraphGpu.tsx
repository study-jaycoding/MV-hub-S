import { useLayoutEffect, useRef, type MutableRefObject } from "react";
import { buildHitIndex, queryRect, hitTop, loadGpuKit,
  type GpuRenderer, type CardAtlas, type HitIndex, type AtlasRequest } from "../../../features/canvas/api";
import type { GraphLayout, Point } from "./assetGraphLayout";
import type { GraphView } from "./assetGraphStore";
import { buildGraphGpuScene, graphGpuConnectionUpdater, type GraphGpuInput } from "./assetGraphGpuScene";

export interface AssetGraphGpuHandle {
  hit(x: number, y: number): string | null;
  paint(at: GraphLayout, dragging?: ReadonlySet<string>, glide?: boolean): void;
  camera(view: GraphView): void;
  read(): GraphLayout;
  requestFrame(): void;
}
export interface AssetGraphGpuProps {
  sceneId: string; input: GraphGpuInput; layoutResult: GraphLayout; displayLayout?: GraphLayout; view: GraphView; width: number; height: number;
  hidden: ReadonlySet<string>; dragging: ReadonlySet<string>; handle: MutableRefObject<AssetGraphGpuHandle | null>;
  interacting?(): boolean;
  onFailure(reason: string): void; onUndrawable(id: string): void; onSize(ratios: ReadonlyMap<string, number>): void;
}

export function AssetGraphGpu(props: AssetGraphGpuProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null), live = useRef(props); live.current = props;
  const counters = useRef({ draw: 0, layout: 0, resource: 0 });
  const update = useRef<(() => void) | null>(null);
  useLayoutEffect(() => {
    const canvas = canvasRef.current!;
    let disposed = false, failed = false, raf = 0;
    let renderer: GpuRenderer | null = null, atlas: CardAtlas | null = null, hit: HitIndex | null = null;
    let tierOf: ((scale: number) => number) | null = null;
    let at = live.current.input.layout, camera = live.current.view, requestedView = camera, dragging = live.current.dragging;
    let input: GraphGpuInput | null = null, result: GraphLayout | null = null;
    let connections: ReturnType<typeof graphGpuConnectionUpdater> | null = null;
    const noDots: [] = [], linePoints = new Map<string, Float32Array>();
    type CardState = { file: boolean; box: HitIndex["boxes"][number]; visible: boolean; ready: boolean; failed: boolean };
    let cards = new Map<string, CardState>(), hitDirty = false;
    let visibleCount = 0, readyCount = 0, failedCount = 0, targetTier = 0;
    const sourceCards = new Map<string, Set<string>>(), bakedCards = new Set<string>();
    const pendingRatios = new Map<string, number>();
    const ensureHit = () => {
      if (hitDirty) { hit = buildHitIndex([...cards.values()].map(c => ({ ...c.box }))); hitDirty = false; }
      return hit;
    };
    let requests: AtlasRequest[] = [], byId = new Map<string, AtlasRequest>();
    let generation = counters.current.draw, layoutGeneration = counters.current.layout, resourceGeneration = ++counters.current.resource, glide = false;
    let changedAt = -Infinity, syncNeeded = true, dirty = true, high = new Set<string>();
    let syncedScale = 0, syncedDpr = 0;
    let appliedHidden: ReadonlySet<string> | null = null, appliedDragging: ReadonlySet<string> | null = null;
    let width = -1, height = -1;
    // A tick may use the remaining 4ms frame budget, including its queue scan.
    // Decode completions can continue within that budget (six slots, unchanged).
    let bakeRemaining = 0, bakeReserve = 1, bakeTimer: number | null = null;
    let tickStart: number | null = null;
    const cancelBake = () => { if (bakeTimer !== null) window.clearTimeout(bakeTimer); bakeTimer = null; };
    const failedSources = new Set<string>(), undrawable = new Set<string>();
    let settleTimer: number | undefined;
    let drawing = false;
    const requestFrame = () => {
      if (disposed || failed || raf || document.hidden) return;
      raf = requestAnimationFrame(frame);
    };
    const cancelWork = () => {
      cancelBake();
      window.clearTimeout(settleTimer);
      cancelAnimationFrame(raf);
      raf = 0;
    };
    const mark = () => {
      counters.current.draw = ++generation;
      canvas.dataset.gen = String(generation);
      dirty = true;
      if (!drawing) requestFrame();
    };
    const fail = (reason: string) => {
      if (disposed || failed) return;
      failed = true; cancelWork(); live.current.onFailure(reason);
    };
    const viewport = (margin: number) => {
      const { width: w, height: h } = live.current;
      return { l: (-camera.x - margin * w) / camera.z, t: (-camera.y - margin * h) / camera.z,
        r: (-camera.x + (1 + margin) * w) / camera.z, b: (-camera.y + (1 + margin) * h) / camera.z };
    };
    const publishMetrics = () => {
      canvas.dataset.visible = String(visibleCount);
      canvas.dataset.visibleReady = String(readyCount);
      canvas.dataset.visibleFailed = String(failedCount);
      canvas.dataset.expected = String(live.current.input.model.cards.length);
      canvas.dataset.scene = String(cards.size); // includes DOM UNDRAWABLE cards
      canvas.dataset.layoutGen = String(layoutGeneration);
      canvas.dataset.glide = glide ? "1" : "0";
    };
    const isReady = (id: string) => {
      const request = byId.get(id);
      return !!atlas && !!request && atlas.lookup(id)?.tier === targetTier && atlas.isReady(request);
    };
    const setVisible = (c: CardState, rect: ReturnType<typeof viewport>) => {
      const b = c.box, visible = b.x <= rect.r && b.x + b.w >= rect.l && b.y <= rect.b && b.y + b.h >= rect.t;
      if (visible === c.visible) return;
      // Offscreen entries may have been evicted since their last bake.
      if (visible) c.ready = isReady(b.id);
      const delta = visible ? 1 : -1;
      visibleCount += delta; readyCount += c.ready ? delta : 0; failedCount += c.failed ? delta : 0;
      c.visible = visible;
    };
    const refreshReady = (changed?: ReadonlySet<string>) => {
      if (!atlas || !tierOf) return;
      targetTier = tierOf(camera.z * (window.devicePixelRatio || 1));
      for (const id of changed ?? cards.keys()) {
        const c = cards.get(id); if (!c) continue;
        const ready = isReady(id);
        if (ready !== c.ready) { if (c.visible) readyCount += ready ? 1 : -1; c.ready = ready; }
      }
      publishMetrics();
    };
    const refreshViewport = () => {
      const rect = viewport(0);
      for (const c of cards.values()) setVisible(c, rect);
      if (tierOf && targetTier !== tierOf(camera.z * (window.devicePixelRatio || 1))) refreshReady();
      publishMetrics();
    };
    const refreshFailure = (src: string) => {
      for (const id of sourceCards.get(src) ?? []) {
        const c = cards.get(id)!, request = byId.get(id)!;
        const missing = request.sources.some(source => failedSources.has(source));
        if (missing !== c.failed) { if (c.visible) failedCount += missing ? 1 : -1; c.failed = missing; }
      }
      publishMetrics();
    };
    const draw = () => {
      if (!renderer || !atlas || failed || disposed || !dirty) return;
      publishMetrics();
      const { width, height } = live.current;
      if (width <= 0 || height <= 0 || document.hidden || renderer.lost()) return;
      renderer.draw({ ...camera, width, height, dpr: window.devicePixelRatio || 1 }, atlas.lookup);
      if (!renderer.lost() && canvas.width > 0 && canvas.height > 0) { canvas.dataset.drawn = String(generation); dirty = false; }
    };
    const position = () => {
      if (!renderer || !hit || !input) return;
      const positions = new Map<string, Point>();
      const rect = viewport(0);
      for (const card of input.cards) {
        const p = at.cards.get(card.card.id), base = input.layout.cards.get(card.card.id), state = cards.get(card.card.id), box = state?.box;
        if (!p || !base || !box) continue;
        const x = card.box.x + p.x - base.x, y = card.box.y + p.y - base.y;
        if (x !== box.x || y !== box.y) {
          positions.set(card.card.id, { x, y }); box.x = x; box.y = y; hitDirty = true;
          setVisible(state!, rect);
        }
      }
      renderer.setPositions(positions, glide);
      if (renderer.setLinePoints) {
        const lines = connections!(at, linePoints);
        if (!renderer.setLinePoints(linePoints)) renderer.setConnections(lines, noDots);
      } else renderer.setConnections(connections!(at), noDots, true);
      renderer.setGroups(new Map(at.boxes.map(b => [b.anchor, { x: b.x0, y: b.y0, w: b.x1 - b.x0, h: b.y1 - b.y0 }])));
      renderer.setResultExport(dragging);
      renderer.setHidden(new Set([...live.current.hidden, ...undrawable]));
    };
    const syncScene = () => {
      if (!renderer || !atlas) return;
      const p = live.current;
      const changed = p.input !== input || p.layoutResult !== result;
      if (!changed && p.hidden === appliedHidden && p.dragging === appliedDragging && p.width === width && p.height === height) return;
      if (p.layoutResult !== result) { at = p.displayLayout ?? p.input.layout; result = p.layoutResult; counters.current.layout = ++layoutGeneration; glide = false; }
      if (p.input !== input) {
        input = p.input;
        connections = graphGpuConnectionUpdater(input);
        const built = buildGraphGpuScene(input);
        requests = built.requests.map(r => ({ ...r, draw: (context, image) => {
          r.draw(context, image); bakedCards.add(r.id);
        } }));
        byId = new Map(requests.map(r => [r.id, r]));
        renderer.setScene(built.scene);
        hit = buildHitIndex(built.scene.cards); hitDirty = false;
        visibleCount = 0; readyCount = 0; failedCount = 0;
        sourceCards.clear();
        cards = new Map(built.scene.cards.map((box, index) => [box.id, {
          file: p.input.cards[index].card.kind === "file", box: { ...box }, visible: false, ready: false, failed: false,
        }]));
        for (const r of requests) {
          cards.get(r.id)!.failed = r.sources.some(src => failedSources.has(src));
          for (const src of r.sources) {
            let ids = sourceCards.get(src);
            if (!ids) sourceCards.set(src, ids = new Set());
            ids.add(r.id);
          }
        }
        refreshViewport(); refreshReady();
        syncNeeded = true; changedAt = performance.now();
      }
      dragging = p.dragging;
      if (changed) position();
      else { renderer.setResultExport(dragging); renderer.setHidden(new Set([...p.hidden, ...undrawable])); }
      if (width !== p.width || height !== p.height || changed) syncNeeded = true;
      appliedHidden = p.hidden; appliedDragging = p.dragging; width = p.width; height = p.height;
      refreshViewport(); mark(); draw();
    };
    const handle: AssetGraphGpuHandle = {
      requestFrame,
      hit: (x, y) => { const index = ensureHit(); return index ? hitTop(index, x, y)?.id ?? null : null; },
      read: () => at,
      paint(next, active = dragging, sliding = false) {
        const finished = glide && !sliding;
        at = next; dragging = active; glide = sliding; changedAt = performance.now(); syncNeeded = true;
        position(); if (finished) ensureHit(); mark(); draw();
      },
      camera(next) {
        if (camera.x === next.x && camera.y === next.y && camera.z === next.z) return;
        camera = next; changedAt = performance.now(); syncNeeded = true; refreshViewport(); mark(); draw();
      },
    };
    update.current = () => {
      try {
        const view = live.current.view;
        if (requestedView.x !== view.x || requestedView.y !== view.y || requestedView.z !== view.z) handle.camera(view);
        requestedView = view; syncScene();
      }
      catch (error) { fail(error instanceof Error ? error.message : "scene"); }
    };
    const canBake = () => !disposed && !failed && !!atlas && !syncNeeded && performance.now() - changedAt >= 150
      && !dragging.size && !glide && !live.current.interacting?.() && !document.hidden;
    const bake = () => {
      if (!canBake() || bakeRemaining < bakeReserve) return;
      const started = performance.now();
      // CardAtlas reads now() once for its start, then for deadline checks.
      // Charge earlier ticks' actual CPU time to this start; idle decode time is
      // excluded. This gives its unchanged 4ms loop the remaining frame budget.
      tickStart = started - (4 - bakeRemaining); bakedCards.clear();
      try {
        const tick = atlas!.tick();
        const { baked, pending } = tick;
        if (pending && !("waitingForDecode" in tick && tick.waitingForDecode)) requestFrame();
        if (baked) {
          // Settled high contains every visible card, so atlas eviction can only
          // affect offscreen entries. Those are rechecked upon entering view.
          // Recheck strips too: a partial upload is not ready until isReady says so.
          refreshReady(bakedCards.size ? bakedCards : undefined); mark();
        }
      }
      catch (error) { fail(error instanceof Error ? error.message : "atlas"); }
      finally {
        tickStart = null;
        const spent = performance.now() - started;
        // Draw/upload is indivisible. Charge actual time and reserve at least
        // the largest observed slice before attempting another in this frame.
        bakeRemaining -= spent;
        bakeReserve = Math.max(bakeReserve, spent);
      }
    };
    const resumeBake = () => {
      if (bakeTimer !== null || !canBake() || bakeRemaining < bakeReserve) return;
      // A task boundary lets the atlas accept all resolved decode promises first.
      bakeTimer = window.setTimeout(() => { bakeTimer = null; bake(); }, 0);
    };
    const frame = () => {
      raf = 0;
      window.clearTimeout(settleTimer);
      if (document.hidden || disposed || failed || !atlas || !renderer || !hit) return;
      drawing = true;
      cancelBake(); bakeRemaining = 4; bakeReserve = 1;
      try {
        if (pendingRatios.size) {
          // 현재 화면의 주소 색인으로만 찾는다. 폴더 표지로는 파일 비율을 바꾸지 않는다.
          const ratios = new Map<string, number>();
          for (const [src, ratio] of pendingRatios) {
            for (const id of sourceCards.get(src) ?? []) if (cards.get(id)?.file) ratios.set(id, ratio);
          }
          pendingRatios.clear();
          if (ratios.size) live.current.onSize(ratios);
        }
        if (syncedDpr && syncedDpr !== (window.devicePixelRatio || 1)) { syncNeeded = true; refreshReady(); mark(); }
        const remaining = 150 - (performance.now() - changedAt);
        const idle = !dragging.size && !glide && !live.current.interacting?.();
        if (idle && remaining > 0) settleTimer = window.setTimeout(requestFrame, Math.ceil(remaining));
        if (idle && remaining <= 0) {
          if (syncNeeded) {
            const index = ensureHit()!;
            const near = new Set(queryRect(index, viewport(1)).map(b => b.id));
            const far = new Set(queryRect(index, viewport(2)).map(b => b.id));
            high = new Set([...near, ...[...high].filter(id => far.has(id))]);
            syncedDpr = window.devicePixelRatio || 1; syncedScale = camera.z * syncedDpr;
            // Resource generation is independent of data-gen: metadata changes only replace that card's key.
            atlas.sync(requests.filter(r => !undrawable.has(r.id)), high, syncedScale, resourceGeneration, syncedDpr);
            syncNeeded = false; refreshReady(); mark();
          }
          bake();
        }
        if (disposed || failed) return;
        draw();
        if (idle && remaining <= 0 && syncNeeded) requestFrame();
      } catch (error) { fail(error instanceof Error ? error.message : "atlas"); }
      finally { drawing = false; }
    };
    const visibility = () => {
      if (document.hidden) { cancelWork(); pendingRatios.clear(); resourceGeneration = ++counters.current.resource; atlas?.reset(resourceGeneration); high.clear(); }
      syncNeeded = true; refreshReady(); mark();
    };
    let resolution: MediaQueryList | undefined;
    const resize = () => {
      resolution?.removeEventListener("change", resize);
      resolution = window.matchMedia?.(`(resolution: ${window.devicePixelRatio || 1}dppx)`);
      resolution?.addEventListener("change", resize);
      syncNeeded = true;
      requestFrame();
    };
    resize();
    window.addEventListener("resize", resize);
    document.addEventListener("visibilitychange", visibility);
    void loadGpuKit().then(kit => {
      if (disposed) return;
      tierOf = kit.atlasTier;
      renderer = kit.createGpuRenderer(canvas, { dimAlpha: .28, dragAlpha: .92, streamLines: true, onContextLost: () => fail("context-lost") });
      if (!renderer) { fail("WebGL"); return; }
      const decodeEvents = { onDecodeReady: requestFrame };
      atlas = kit.createCardAtlas({ ...decodeEvents, uploader: renderer, now: () => {
        if (tickStart !== null) { const start = tickStart; tickStart = null; return start; }
        return performance.now();
      }, makeCanvas: kit.makeCanvas, budgets: { bakeMs: 4 },
        decode: async (src, w, h) => {
          const resource = resourceGeneration;
          const bitmap = await kit.decodeImage(src, w, h, size => {
            if (disposed || failed || resource !== resourceGeneration || !sourceCards.has(src) || !(size.w > 0 && size.h > 0)) return;
            pendingRatios.set(src, Math.max(.25, Math.min(4, size.w / size.h)));
            requestFrame();
          });
          if (disposed || failed || resource !== resourceGeneration) { if (bitmap && bitmap !== kit.UNDRAWABLE) bitmap.close(); return null; }
          if (bitmap === null) failedSources.add(src); else failedSources.delete(src);
          refreshFailure(src); resumeBake(); requestFrame();
          return bitmap;
        },
        onUndrawable: id => {
          if (disposed || failed) return;
          undrawable.add(id); live.current.onUndrawable(id); syncNeeded = true; position(); mark();
        },
      });
      live.current.handle.current = handle;
      syncScene();
    }).catch(error => fail(error instanceof Error ? error.message : "import"));
    return () => {
      disposed = true; resourceGeneration = ++counters.current.resource; cancelWork();
      resolution?.removeEventListener("change", resize);
      window.removeEventListener("resize", resize);
      document.removeEventListener("visibilitychange", visibility);
      if (live.current.handle.current === handle) live.current.handle.current = null;
      update.current = null; atlas?.dispose(); renderer?.destroy();
    };
  }, [props.sceneId]);
  useLayoutEffect(() => { update.current?.(); }, [props.input, props.layoutResult, props.view, props.width, props.height, props.hidden, props.dragging]);
  return <canvas ref={canvasRef} className="agv-gpu" data-graph-gpu="" data-gen="0" data-drawn="-1" data-layout-gen="0"
    data-glide="0" data-expected={props.input.model.cards.length} data-scene="0" data-visible="0" data-visible-ready="0" data-visible-failed="0" aria-hidden="true" />;
}
