export interface AtlasRequest {
  id: string;
  key: string;
  w: number;
  h: number;
  scale?: number; // 스포트라이트처럼 카드 자체가 커진 비율
  minScreenScale?: number;
  sources: string[];
  draw: (g: CanvasRenderingContext2D, imageOf: (src: string) => CanvasImageSource | null) => void;
}

export interface AtlasUploader {
  ensurePage(page: number, width: number, height?: number): void;
  upload(page: number, x: number, y: number, source: HTMLCanvasElement | OffscreenCanvas, w: number, h: number): void;
  deletePage(page: number): void;
}

export interface AtlasBudgets {
  textureBytes: number;
  cpuBytes: number;
  bakeMs: number;
  uploadPx: number;
  decodes: number;
  pageSize: number;
}

export interface AtlasRegion {
  page: number;
  u0: number;
  v0: number;
  u1: number;
  v1: number;
  tier: number;
}

export interface CardAtlas {
  /** Only a settled, unchanged camera/tier can replace existing request ids without a full sync. */
  patch(reqs: AtlasRequest[], removed: ReadonlySet<string>, visibleIds: ReadonlySet<string>, screenScale: number, generation: number, pixelRatio?: number): boolean;
  sync(reqs: AtlasRequest[], visibleIds: ReadonlySet<string>, screenScale: number, generation: number, pixelRatio?: number): void;
  tick(): { baked: number; uploadedPx: number; pending: number; waitingForDecode?: boolean };
  lookup(id: string): AtlasRegion | null;
  isReady(request: Pick<AtlasRequest, "id" | "key" | "w" | "h" | "scale" | "minScreenScale">): boolean;
  textureBytes(): number;
  cpuBytes(): number;
  cpuPeak(): number;
  reset(generation: number): void;
  dispose(): void;
}

type Box = { x: number; y: number; w: number; h: number };
type Page = { id: number; width: number; height: number; free: Box[]; used: number };
type Slot = Box & { page: Page };
type Entry = { key: string; w: number; h: number; tier: number; slot: Slot; region: AtlasRegion };
type Job = {
  req: AtlasRequest; tier: number; slot: Slot | null; row: number; cancelled: boolean; generation: number;
  images: Map<string, ImageBitmap | null>; sources: string[]; next: number; loading: number;
};

/** 굽는 해상도 단계 — 화면 배율(배율 × 기기 배율) 0.5 이상은 그 값 그대로(기존 판 상한 2.5, G0은 예산으로 제한), 아래는 1/4·1/2.
 *  확대는 배율 그대로 구워야 텍스처 1점이 화면 1점에 맞는다(12-10 실측 — 옛 {1/4,1/2,1,2} 는 125%·240% 에서 흐렸다).
 *  하나의 판 축소는 tierOf에서 실측으로 맞춘 굽기 배율 하한 1을 먼저 적용한다. */
export const atlasTier = (scale: number, physical = false) => scale >= 0.5 ? (physical ? scale : Math.min(scale, 2.5)) : scale <= 0.3125 ? 0.25 : 0.5;

const MiB = 1024 * 1024;
const defaults: AtlasBudgets = {
  textureBytes: 128 * MiB, cpuBytes: 64 * MiB, bakeMs: 4,
  uploadPx: 4 * 1024 * 1024, decodes: 6, pageSize: 1024,
};

export function createCardAtlas(deps: {
  uploader: AtlasUploader;
  now: () => number;
  makeCanvas: (w: number, h: number) => HTMLCanvasElement | OffscreenCanvas;
  // 디코더는 원본 비트맵을 먼저 만들지 않고 두 상한 안으로 디코드해야 예약량이 실제 할당을 보장한다.
  //  "undrawable" = 원본 크기를 디코드 없이 알 수 없어 그리지 못하는 그림 — 지금 작업(취소·세대 검사를 통과)일 때만 onUndrawable 로 알린다.
  onDecodeReady?: () => void;
  decode: (src: string, resizeWidth: number, resizeHeight: number, onSize?: (size: { w: number; h: number }) => void) => Promise<ImageBitmap | null | "undrawable">;
  onUndrawable?: (requestId: string) => void;
  /** 디코드가 안 원본 크기 — 지금 작업(취소·세대 검사 통과)일 때만 */
  onImageSize?: (requestId: string, size: { w: number; h: number }) => void;
  budgets?: Partial<AtlasBudgets>;
  physicalScale?: boolean;
  maxTextureSize?: number;
}): CardAtlas {
  const budget = { ...defaults, ...deps.budgets };
  for (const name of Object.keys(defaults) as Array<keyof AtlasBudgets>) {
    if (!Number.isFinite(budget[name]) || budget[name] <= 0) throw new RangeError(`Invalid atlas budget: ${name}`);
    budget[name] = Math.min(defaults[name], budget[name]);
  }
  budget.decodes = Math.max(1, Math.floor(budget.decodes));
  budget.uploadPx = Math.max(1, Math.floor(budget.uploadPx));
  const pages = new Map<number, Page>();
  const entries = new Map<string, Entry>();
  const evicted = new Set<string>();
  const prepared = new Map<string, Job>();
  const prefetchBlocked = new Set<string>();
  let requests: AtlasRequest[] = [];
  let requestsById = new Map<string, AtlasRequest>();
  let visible = new Set<string>();
  let sparseRequests: AtlasRequest[] | null = null;
  let requestIndices = new Map<string, number>();
  let scale = 1;
  let dpr = 1;
  let generation = 0;
  let pageId = 0;
  let disposed = false;
  let job: Job | null = null;
  let decodeCount = 0;
  let decodeReservedBytes = 0;
  let bitmapBytes = 0;
  let canvasBytes = 0;
  let cpuPeakBytes = 0;
  const recordCpuPeak = (incoming = 0) => { cpuPeakBytes = Math.max(cpuPeakBytes, bitmapBytes + canvasBytes + incoming); };
  let failure: Error | null = null;
  // 할 일이 없다고 확인한 뒤 sync 가 오기 전까지는 tick 이 요청 전체를 다시 훑지 않는다(조작 중 매 프레임 불린다)
  let settled = false;

  const textureBytes = () => [...pages.values()].reduce((n, p) => n + p.width * p.height * 4, 0);
  const pixels = (r: AtlasRequest, tier: number) => ({ w: Math.max(1, Math.ceil(r.w * tier)), h: Math.max(1, Math.ceil(r.h * tier)) });
  const tierOf = (r: Pick<AtlasRequest, "id" | "w" | "h" | "scale" | "minScreenScale">) => {
    const screen = Math.max(scale, (r.minScreenScale ?? 0) * dpr) * (r.scale ?? 1);
    // 50% 실측의 DOM과 맞춘 하한은 기기 배율이 아니라 1이다. 25% 미만의 낮은 단계는 유지한다.
    const raster = deps.physicalScale && screen >= dpr * .25 ? Math.max(screen, 1) : screen;
    const requested = !visible.has(r.id) || (evicted.has(r.id) && !entries.has(r.id))
      ? 0.25 : atlasTier(raster, deps.physicalScale);
    if (!deps.physicalScale) return requested;
    // 한 장 교체 때 옛 그림도 살아 있다. 두 페이지가 예산에 들어가는 변 길이까지만 굽는다.
    const side = Math.min(deps.maxTextureSize ?? 4096, 2 ** Math.floor(Math.log2(Math.sqrt(budget.textureBytes / 8))));
    return Math.min(requested, side / r.w, side / r.h);
  };
  const matches = (r: AtlasRequest, tier: number, e?: Entry) => e && e.key === r.key && e.w === r.w && e.h === r.h && e.tier === tier;

  function release(slot: Slot) {
    const p = slot.page;
    p.used--;
    if (!p.used) {
      deps.uploader.deletePage(p.id);
      pages.delete(p.id);
      return;
    }
    p.free.push({ x: slot.x, y: slot.y, w: slot.w, h: slot.h });
    // 이웃 빈칸을 합쳐 반복 교체가 쓸 수 없는 조각을 쌓지 않게 한다.
    for (let a = 0; a < p.free.length; a++) {
      for (let b = a + 1; b < p.free.length; b++) {
        const x = p.free[a], y = p.free[b];
        if (x.y === y.y && x.h === y.h && (x.x + x.w === y.x || y.x + y.w === x.x)) {
          p.free[a] = { x: Math.min(x.x, y.x), y: x.y, w: x.w + y.w, h: x.h };
        } else if (x.x === y.x && x.w === y.w && (x.y + x.h === y.y || y.y + y.h === x.y)) {
          p.free[a] = { x: x.x, y: Math.min(x.y, y.y), w: x.w, h: x.h + y.h };
        } else continue;
        p.free.splice(b, 1);
        a = -1;
        break;
      }
    }
  }

  function take(p: Page, w: number, h: number): Slot | null {
    const i = p.free.findIndex((b) => b.w >= w && b.h >= h);
    if (i < 0) return null;
    const b = p.free.splice(i, 1)[0];
    if (b.w > w) p.free.push({ x: b.x + w, y: b.y, w: b.w - w, h });
    if (b.h > h) p.free.push({ x: b.x, y: b.y + h, w: b.w, h: b.h - h });
    p.used++;
    return { page: p, x: b.x, y: b.y, w, h };
  }

  function allocate(r: AtlasRequest, tier: number): Slot {
    const { w, h } = pixels(r, tier);
    if (w > budget.uploadPx) throw new RangeError("Atlas row exceeds upload budget");
    const width = 2 ** Math.ceil(Math.log2(Math.max(budget.pageSize, w)));
    const height = 2 ** Math.ceil(Math.log2(Math.max(budget.pageSize, h)));
    const tryAllocate = () => {
      for (const p of pages.values()) {
        const slot = take(p, w, h);
        if (slot) return slot;
      }
      if (textureBytes() + width * height * 4 > budget.textureBytes) return null;
      const p: Page = { id: pageId++, width, height, free: [{ x: 0, y: 0, w: width, h: height }], used: 0 };
      deps.uploader.ensurePage(p.id, width, height);
      pages.set(p.id, p);
      return take(p, w, h);
    };
    let slot = tryAllocate();
    if (slot) return slot; // 빈 칸을 찾았으면 전체 요청의 퇴거 후보를 정렬할 필요가 없다.
    const victims = [...entries].filter(([id]) => !visible.has(id))
      .sort((a, b) => b[1].tier - a[1].tier || b[1].slot.w * b[1].slot.h - a[1].slot.w * a[1].slot.h);
    for (const [id, e] of victims) {
      if (slot) break;
      entries.delete(id);
      evicted.add(id);
      release(e.slot);
      slot = tryAllocate();
    }
    if (!slot) throw new RangeError("Atlas texture budget exhausted");
    return slot;
  }

  function closeImages(j: Job) {
    for (const img of j.images.values()) {
      if (img) { bitmapBytes -= img.width * img.height * 4; img.close(); }
    }
    j.images.clear();
  }

  function cancelJob(j: Job | null = job) {
    if (!j) return;
    j.cancelled = true;
    closeImages(j);
    if (j.slot) release(j.slot);
    prepared.delete(j.req.id);
    if (j === job) { job = null; failure = null; }
  }

  function stripHeight(j: Job) {
    const { w, h } = pixels(j.req, j.tier);
    // 절반은 굽기 띠에 남겨 여러 원본을 가진 현재 카드도 끝까지 준비할 수 있게 한다.
    const rows = Math.floor(Math.min(budget.uploadPx, Math.floor(budget.cpuBytes / 8)) / w);
    if (rows < 1) throw new RangeError("Atlas row exceeds CPU or upload budget");
    return Math.min(h - j.row, rows);
  }

  function trimPrefetch(bytes: number, keep: Job) {
    for (const other of [...prepared.values()].reverse()) {
      if (bitmapBytes + decodeReservedBytes + bytes <= budget.cpuBytes / 2) break;
      if (other === keep) continue;
      prefetchBlocked.add(other.req.id);
      cancelJob(other);
    }
  }

  function decodeImages(j: Job) {
    const { w } = pixels(j.req, j.tier);
    while (!j.cancelled && !failure && j.next < j.sources.length && decodeCount < budget.decodes) {
      const side = Math.min(w, Math.floor(Math.sqrt(budget.cpuBytes / 8 / j.sources.length)));
      if (side < 1) throw new RangeError("Atlas image count exceeds CPU budget");
      const reserve = side * side * 4;
      if (j === job) trimPrefetch(reserve, j);
      if (bitmapBytes + decodeReservedBytes + reserve > budget.cpuBytes / 2) break;
      const src = j.sources[j.next++];
      decodeCount++;
      decodeReservedBytes += reserve;
      j.loading++;
      const accept = (result: ImageBitmap | null | "undrawable") => {
        const img = result === "undrawable" ? null : result;
        decodeCount--;
        decodeReservedBytes -= reserve;
        j.loading--;
        // 취소된 작업도 자리를 돌려주면 다음 카드의 디코드를 시작할 수 있다.
        if (!disposed && !settled) deps.onDecodeReady?.();
        const bytes = img ? img.width * img.height * 4 : 0;
        recordCpuPeak(bytes);
        if (disposed || j.cancelled || j.generation !== generation) { img?.close(); return; }
        if (result === "undrawable") deps.onUndrawable?.(j.req.id); // 늦은·취소된 작업은 위에서 걸러졌다
        if (img && (img.width > side || img.height > side)) {
          img?.close();
          if (j === job) failure = new RangeError("Atlas decoder exceeded requested dimensions");
          else { prefetchBlocked.add(j.req.id); cancelJob(j); }
        } else {
          bitmapBytes += bytes;
          j.images.set(src, img);
        }
      };
      const onSize = deps.onImageSize && ((size: { w: number; h: number }) => {
        if (!disposed && !j.cancelled && j.generation === generation) deps.onImageSize!(j.req.id, size);
      });
      // 동기 예외도 실패 이미지로 처리해 다른 그림의 준비를 막지 않는다.
      try { Promise.resolve(onSize ? deps.decode(src, side, side, onSize) : deps.decode(src, side, side)).then(accept, () => accept(null)); }
      catch { accept(null); }
    }
  }

  function prepare(waiting: AtlasRequest[]) {
    const first = waiting[0];
    const head = waiting.slice(0, 9);
    const ids = new Set(head.map((r) => r.id));
    for (const j of prepared.values()) if (!ids.has(j.req.id)) cancelJob(j);
    for (const r of head) {
      if (!prepared.has(r.id) && (r === first || !prefetchBlocked.has(r.id))) {
        prepared.set(r.id, {
          req: { ...r }, tier: tierOf(r), slot: null, row: 0, cancelled: false, generation,
          images: new Map(), sources: [...new Set(r.sources)], next: 0, loading: 0,
        });
      }
    }
    job = first ? prepared.get(first.id) ?? null : null;
    if (job) decodeImages(job);
    for (const r of head) {
      const j = prepared.get(r.id);
      if (j && j !== job) decodeImages(j);
    }
  }

  function reset(nextGeneration: number) {
    for (const j of prepared.values()) cancelJob(j);
    for (const p of pages.values()) deps.uploader.deletePage(p.id);
    pages.clear();
    entries.clear();
    evicted.clear();
    prefetchBlocked.clear();
    requests = []; sparseRequests = null; requestIndices.clear();
    requestsById.clear();
    failure = null;
    generation = nextGeneration;
    settled = false;
  }

  const atlas: CardAtlas = {
    patch(reqs, removed, visibleIds, screenScale, nextGeneration, pixelRatio = 1) {
      if (disposed || !settled || generation !== nextGeneration || scale !== screenScale || dpr !== pixelRatio) return false;
      const ids = new Set<string>();
      for (const r of reqs) {
        if (ids.has(r.id) || !Number.isFinite(r.w) || !Number.isFinite(r.h) || r.w <= 0 || r.h <= 0
          || (r.scale !== undefined && (!Number.isFinite(r.scale) || r.scale <= 0))) throw new RangeError("Invalid atlas request");
        ids.add(r.id);
      }
      if (reqs.some(r => !requestsById.has(r.id)) || [...removed].some(id => requestsById.has(id) && !ids.has(id))) return false;
      for (const r of reqs) {
        requests[requestIndices.get(r.id)!] = r; requestsById.set(r.id, r);
        if (visibleIds.has(r.id)) visible.add(r.id); else visible.delete(r.id);
        prefetchBlocked.delete(r.id);
      }
      sparseRequests = reqs; settled = false;
      return true;
    },
    sync(reqs, visibleIds, screenScale, nextGeneration, pixelRatio = 1) {
      if (disposed) return;
      if (generation !== nextGeneration) reset(nextGeneration);
      if (!Number.isFinite(screenScale) || screenScale <= 0) throw new RangeError("Invalid atlas scale");
      const ids = new Set<string>();
      for (const r of reqs) {
        if (ids.has(r.id) || !Number.isFinite(r.w) || !Number.isFinite(r.h) || r.w <= 0 || r.h <= 0
          || (r.scale !== undefined && (!Number.isFinite(r.scale) || r.scale <= 0))) throw new RangeError("Invalid atlas request");
        ids.add(r.id);
      }
      requests = reqs.slice(); sparseRequests = null;
      requestIndices = new Map(requests.map((r, i) => [r.id, i]));
      visible = new Set(visibleIds);
      scale = screenScale;
      dpr = pixelRatio;
      settled = false;
      requestsById = new Map(requests.map((r) => [r.id, r]));
      for (const j of prepared.values()) {
        const r = requestsById.get(j.req.id);
        if (!r || r.key !== j.req.key || r.w !== j.req.w || r.h !== j.req.h || tierOf(r) !== j.tier) cancelJob(j);
      }
      prefetchBlocked.clear();
      for (const [id, e] of entries) if (!ids.has(id)) { entries.delete(id); release(e.slot); evicted.delete(id); }
      for (const id of evicted) if (!ids.has(id)) evicted.delete(id);
      const first = requests.find((r) => visible.has(r.id) && !matches(r, tierOf(r), entries.get(r.id)))
        ?? requests.find((r) => !evicted.has(r.id) && !matches(r, tierOf(r), entries.get(r.id)));
      job = first ? prepared.get(first.id) ?? null : null;
    },
    tick() {
      if (disposed) return { baked: 0, uploadedPx: 0, pending: 0 };
      if (failure) { const error = failure; cancelJob(); failure = null; throw error; }
      if (settled && !job) return { baked: 0, uploadedPx: 0, pending: 0 };
      const start = deps.now();
      let baked = 0, uploadedPx = 0;
      const waiting = (sparseRequests ?? requests).filter((r) => !matches(r, tierOf(r), entries.get(r.id)) && (visible.has(r.id) || !evicted.has(r.id)))
        .sort((a, b) => Number(visible.has(b.id)) - Number(visible.has(a.id)));
      const bakedIds = new Set<string>();
      prepare(waiting);
      while (deps.now() - start < budget.bakeMs) {
        const ready = waiting.find((r) => {
          const j = prepared.get(r.id);
          return j && !j.cancelled && !bakedIds.has(r.id) && !j.loading && j.next === j.sources.length;
        });
        const j = ready ? prepared.get(ready.id) : undefined;
        if (!j || failure) break;
        if (!visible.has(j.req.id) && evicted.has(j.req.id)) {
          cancelJob(j);
          waiting.splice(waiting.findIndex((r) => r.id === j.req.id), 1);
          prepare(waiting);
          continue;
        }
        const sizePx = pixels(j.req, j.tier);
        const h = stripHeight(j);
        const px = sizePx.w * h;
        if (uploadedPx + px > budget.uploadPx) break;
        trimPrefetch(0, j);
        if (bitmapBytes + decodeReservedBytes + px * 4 > budget.cpuBytes) { cancelJob(j); throw new RangeError("Atlas baking buffer exceeds CPU budget"); }
        j.slot ??= allocate(j.req, j.tier);
        let canvas: HTMLCanvasElement | OffscreenCanvas | null = null;
        try {
          canvas = deps.makeCanvas(j.slot.w, h);
          canvasBytes = px * 4;
          recordCpuPeak();
          const g = canvas.getContext("2d") as CanvasRenderingContext2D | null;
          if (!g) throw new Error("Atlas Canvas2D unavailable");
          g.save();
          g.setTransform(j.tier, 0, 0, j.tier, 0, -j.row);
          g.beginPath();
          g.rect(0, j.row / j.tier, j.req.w, h / j.tier);
          g.clip();
          j.req.draw(g, (src) => j.images.get(src) ?? null);
          g.restore();
          deps.uploader.upload(j.slot.page.id, j.slot.x, j.slot.y + j.row, canvas, j.slot.w, h);
        } catch (error) {
          cancelJob(j);
          throw error;
        } finally {
          if (canvas) { canvas.width = 0; canvas.height = 0; } // 굽고 올린 뒤 놓는다(CPU 굽기 버퍼 예산)
          canvasBytes = 0;
          closeImages(j);
        }
        baked++;
        bakedIds.add(j.req.id);
        uploadedPx += px;
        j.row += h;
        if (j.row < j.slot.h) {
          // 띠 사이에는 비트맵을 놓고 다음 프레임에 필요한 크기로 다시 받는다.
          j.next = 0;
          prepare(waiting);
          continue;
        }
        const old = entries.get(j.req.id);
        const s = j.slot, { width, height } = s.page;
        entries.set(j.req.id, {
          key: j.req.key, w: j.req.w, h: j.req.h, tier: j.tier, slot: s,
          // 들여쓰지 않고 그린 크기 그대로 — 반 텍셀 들여쓰면 w 점을 w−1 점에 펴 그려 흐리다. 옆 칸 번짐은 셰이더가 영역 안쪽으로 자른다
          region: { page: s.page.id, tier: j.tier, u0: s.x / width, v0: s.y / height, u1: (s.x + j.req.w * j.tier) / width, v1: (s.y + j.req.h * j.tier) / height },
        });
        if (old) release(old.slot);
        evicted.delete(j.req.id);
        const waitingIndex = waiting.findIndex((r) => r.id === j.req.id);
        if (waitingIndex >= 0 && matches(j.req, tierOf(j.req), entries.get(j.req.id))) waiting.splice(waitingIndex, 1);
        prepared.delete(j.req.id);
        if (job === j) job = null;
        prefetchBlocked.delete(j.req.id);
        prepare(waiting);
      }
      const pending = waiting.length;
      if (!pending) settled = true;
      const waitingForDecode = pending > 0 && decodeCount > 0 && !failure &&
        ![...prepared.values()].some(j => !j.loading && j.next === j.sources.length);
      return waitingForDecode ? { baked, uploadedPx, pending, waitingForDecode } : { baked, uploadedPx, pending };
    },
    lookup: (id) => entries.get(id)?.region ?? null,
    isReady: (r) => {
      const current = requestsById.get(r.id);
      return !!current && current.key === r.key && current.w === r.w && current.h === r.h
        && (current.scale ?? 1) === (r.scale ?? 1) && (current.minScreenScale ?? 0) === (r.minScreenScale ?? 0)
        && !!matches(current, tierOf(current), entries.get(r.id));
    },
    textureBytes,
    cpuBytes: () => bitmapBytes + canvasBytes,
    cpuPeak: () => cpuPeakBytes,
    reset,
    dispose() { if (!disposed) { reset(generation + 1); disposed = true; } },
  };
  return atlas;
}
