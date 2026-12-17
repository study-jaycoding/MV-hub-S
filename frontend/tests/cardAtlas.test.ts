// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { createCardAtlas, type AtlasBudgets, type AtlasRequest, type AtlasUploader } from "../src/features/canvas/gpu/cardAtlas";
import { createGpuRenderer, type GpuScene } from "../src/features/canvas/gpu/gpuRenderer";

function harness(budgets: Partial<AtlasBudgets> = {}) {
  let clock = 0;
  const pages = new Map<number, { width: number; height: number }>();
  const events: string[] = [];
  const g = { save: vi.fn(), restore: vi.fn(), setTransform: vi.fn(), beginPath: vi.fn(), rect: vi.fn(), clip: vi.fn() };
  const canvases: Array<{ width: number; height: number }> = [];
  const uploader: AtlasUploader = {
    ensurePage: vi.fn((id, width, height = width) => { pages.set(id, { width, height }); events.push(`add:${id}`); }),
    upload: vi.fn((page) => { events.push(`upload:${page}`); }),
    deletePage: vi.fn((id) => { pages.delete(id); events.push(`delete:${id}`); }),
  };
  const decode = vi.fn<(...args: [string, number, number]) => Promise<ImageBitmap | null>>().mockResolvedValue(null);
  const onDecodeReady = vi.fn();
  const atlas = createCardAtlas({
    onDecodeReady, now: () => clock,
    makeCanvas: (width, height) => {
      const canvas = { width, height, getContext: () => g };
      canvases.push(canvas);
      return canvas as unknown as HTMLCanvasElement;
    },
    uploader, decode, budgets,
  });
  const request = (id: string, w = 40, h = 20, cost = 0): AtlasRequest => ({
    id, key: id, w, h, sources: [], draw: vi.fn(() => { clock += cost; }),
  });
  const sync = (reqs: AtlasRequest[], scale = 1, visible = reqs.map((r) => r.id), generation = 1) => atlas.sync(reqs, new Set(visible), scale, generation);
  return { atlas, request, sync, uploader, decode, g, pages, events, canvases, onDecodeReady };
}

function bitmap(width = 8, height = 8) {
  return { width, height, close: vi.fn() } as unknown as ImageBitmap;
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
}
const flush = async () => { await Promise.resolve(); await Promise.resolve(); };

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe("cardAtlas", () => {
  it("records the six-per-tick ceiling even with immediately resolved cached decodes (F2)", async () => {
    const h = harness(); h.decode.mockImplementation(async () => bitmap());
    const requests = Array.from({ length: 2000 }, (_, i) => ({ ...h.request(`cached-${i}`), sources: [`cached://${i}`] }));
    h.sync(requests, .25);
    let frames = 0, baked = 0, largestBatch = 0;
    while (baked < requests.length && frames < 400) {
      const result = h.atlas.tick(); frames++; baked += result.baked; largestBatch = Math.max(largestBatch, result.baked);
      await flush();
    }
    expect(baked).toBe(2000); expect(largestBatch).toBe(6); expect(frames).toBe(335);
    expect((frames - 1) * 1000 / 60).toBeGreaterThan(5000);
    expect(requests.every(r => h.atlas.isReady(r))).toBe(true);
    h.atlas.dispose();
  });
  it.each([1, 1.25, 1.5, 2])("하나의 판 축소는 화면 배율과 1 중 큰 값으로 굽고 확대는 그대로 둔다 (기기 배율 %s)", dpr => {
    const g = { save() {}, restore() {}, setTransform() {}, beginPath() {}, rect() {}, clip() {} };
    const upload = vi.fn();
    const atlas = createCardAtlas({ physicalScale: true, now: () => 0,
      uploader: { ensurePage() {}, upload, deletePage() {} }, decode: async () => null,
      makeCanvas: (width, height) => ({ width, height, getContext: () => g }) as unknown as HTMLCanvasElement });
    const body = { id: "text", key: "text", w: 200, h: 120, sources: [], draw() {} };
    const spot = { ...body, id: "spot", scale: 1.35 };
    const outside = { ...body, id: "outside" };
    const requests = [body, spot, outside], visible = new Set([body.id, spot.id]);
    for (const zoom of [2.36, 1.33, 1.3, 1, .75, .513158, .5, .25]) {
      atlas.sync(requests, visible, zoom * dpr, 1, dpr); atlas.tick();
      expect(atlas.lookup(body.id)?.tier).toBeCloseTo(Math.max(zoom * dpr, 1));
      expect(atlas.lookup(spot.id)?.tier).toBeCloseTo(Math.max(zoom * dpr * 1.35, 1));
      expect(atlas.lookup(outside.id)?.tier).toBe(.25);
      expect(atlas.isReady(body)).toBe(true);
    }
    atlas.sync(requests, visible, .513158 * dpr, 1, dpr); atlas.tick();
    upload.mockClear();
    atlas.sync(requests, visible, .513158 * dpr, 1, dpr);
    expect(atlas.tick().baked).toBe(0); expect(upload).not.toHaveBeenCalled();
    // 25% 문턱 바로 아래와 아주 멀리 볼 때의 낮은 단계는 그대로 둔다.
    for (const zoom of [.249, .2]) {
      atlas.sync([body], visible, zoom * dpr, 1, dpr); atlas.tick();
      expect(atlas.lookup(body.id)?.tier).toBe(zoom * dpr <= .3125 ? .25 : .5);
    }
    expect(atlas.textureBytes()).toBeLessThanOrEqual(128 * 1024 * 1024);
    expect(atlas.cpuPeak()).toBeLessThanOrEqual(64 * 1024 * 1024);
    atlas.dispose();
  });

  it("최신 열쇠·크기·씬 세대의 굽기가 끝나기 전에는 교체 준비가 아니다", () => {
    const h = harness();
    const a = h.request("a"); h.sync([a]);
    expect(h.atlas.isReady(a)).toBe(false); h.atlas.tick(); expect(h.atlas.isReady(a)).toBe(true);
    const next = { ...a, key: "new", w: 80 };
    h.sync([next]); expect(h.atlas.lookup("a")).not.toBeNull();
    expect(h.atlas.isReady(next)).toBe(false); expect(h.atlas.isReady(a)).toBe(false);
    h.atlas.tick(); expect(h.atlas.isReady(next)).toBe(true);
    h.sync([next], 1, ["a"], 2); expect(h.atlas.isReady(next)).toBe(false);
  });

  it.each([1, 1.25, 1.5, 2])("G0 줌 250%% × 기기 배율 %s × 스포트라이트를 예산 안에서 그대로 굽는다", dpr => {
    const g = { save() {}, restore() {}, setTransform: vi.fn(), beginPath() {}, rect() {}, clip() {} };
    const atlas = createCardAtlas({ physicalScale: true, now: () => 0,
      uploader: { ensurePage() {}, upload() {}, deletePage() {} }, decode: async () => null,
      makeCanvas: (width, height) => ({ width, height, getContext: () => g }) as unknown as HTMLCanvasElement });
    const r = { id: "a", key: "a", w: 152, h: 130, scale: 1.35, sources: [], draw() {} };
    atlas.sync([r], new Set(["a"]), 2.5 * dpr, 1); atlas.tick();
    expect(atlas.lookup("a")?.tier).toBeCloseTo(2.5 * dpr * 1.35);
    expect(atlas.isReady(r)).toBe(true);
    expect(atlas.textureBytes()).toBeLessThanOrEqual(128 * 1024 * 1024);
    expect(atlas.cpuPeak()).toBeLessThanOrEqual(64 * 1024 * 1024);
    atlas.dispose();
  });

  it("G0 큰 카드는 예산에 맞게 해상도를 낮추고 띠로 나눠 굽는다", () => {
    const g = { save() {}, restore() {}, setTransform() {}, beginPath() {}, rect() {}, clip() {} };
    const atlas = createCardAtlas({ physicalScale: true, now: () => 0,
      uploader: { ensurePage() {}, upload() {}, deletePage() {} }, decode: async () => null,
      makeCanvas: (width, height) => ({ width, height, getContext: () => g }) as unknown as HTMLCanvasElement });
    const r = { id: "large", key: "v1", w: 2000, h: 8000, sources: [], draw() {} };
    atlas.sync([r], new Set([r.id]), 5, 1);
    for (let i = 0; i < 10 && !atlas.isReady(r); i++) atlas.tick();
    expect(atlas.isReady(r)).toBe(true); expect(atlas.lookup(r.id)?.tier).toBeCloseTo(4096 / 8000);
    expect(atlas.textureBytes()).toBeLessThanOrEqual(128 * 1024 * 1024);
    expect(atlas.cpuPeak()).toBeLessThanOrEqual(64 * 1024 * 1024);
    atlas.dispose();
  });

  it("축소 하한이 있는 이름표는 기기 배율까지 반영해 굽는다", () => {
    const h = harness(), request = { ...h.request("page"), minScreenScale: .75, scale: 1.35 };
    h.atlas.sync([request], new Set([request.id]), .2, 1, 2);
    h.atlas.tick(); expect(h.atlas.lookup(request.id)?.tier).toBeCloseTo(1.5 * 1.35);
    expect(h.atlas.isReady(request)).toBe(true);
    expect(h.atlas.isReady({ ...request, minScreenScale: 1 })).toBe(false);
    h.atlas.sync([request], new Set([request.id]), 2.36, 1, 2);
    h.atlas.tick(); expect(h.atlas.lookup(request.id)?.tier).toBe(2.5); // 기존 판 상한은 유지
  });
  it("그릴 수 없는 그림(undrawable)은 지금 작업일 때만 onUndrawable 로 알리고 그림 없이 굽는다 — 취소된 작업의 늦은 결과는 버린다", async () => {
    const onUndrawable = vi.fn();
    const pending = new Map<string, ReturnType<typeof deferred<ImageBitmap | null | "undrawable">>>();
    const g = { save: vi.fn(), restore: vi.fn(), setTransform: vi.fn(), beginPath: vi.fn(), rect: vi.fn(), clip: vi.fn() };
    const atlas = createCardAtlas({
      now: () => 0, makeCanvas: (width, height) => ({ width, height, getContext: () => g }) as unknown as HTMLCanvasElement,
      uploader: { ensurePage: vi.fn(), upload: vi.fn(), deletePage: vi.fn() },
      decode: (src) => { const d = deferred<ImageBitmap | null | "undrawable">(); pending.set(src, d); return d.promise; },
      onUndrawable,
    });
    const req = (id: string, src: string): AtlasRequest => ({ id, key: id, w: 40, h: 20, sources: [src], draw: vi.fn() });
    atlas.sync([req("a", "/a")], new Set(["a"]), 1, 1);
    atlas.tick(); // a 의 디코드 시작
    atlas.sync([req("b", "/b")], new Set(["b"]), 1, 1);
    atlas.tick(); // a 를 취소하고 b 시작
    pending.get("/a")!.resolve("undrawable");
    await flush();
    expect(onUndrawable).not.toHaveBeenCalled();
    pending.get("/b")!.resolve("undrawable");
    await flush();
    expect(onUndrawable.mock.calls).toEqual([["b"]]);
    for (let i = 0; i < 3; i++) atlas.tick();
    expect(atlas.lookup("b")).not.toBeNull(); // 그림 없이 구웠다(그 카드는 SceneBoard 가 미지원으로 센다)
  });
  it("그림 원본 크기는 지금 작업일 때만 onImageSize 로 알린다 — 취소된 작업의 늦은 크기는 버린다(Layout 비율 배우기)", () => {
    const onImageSize = vi.fn();
    const sizes = new Map<string, (size: { w: number; h: number }) => void>();
    const g = { save: vi.fn(), restore: vi.fn(), setTransform: vi.fn(), beginPath: vi.fn(), rect: vi.fn(), clip: vi.fn() };
    const atlas = createCardAtlas({
      now: () => 0, makeCanvas: (width, height) => ({ width, height, getContext: () => g }) as unknown as HTMLCanvasElement,
      uploader: { ensurePage: vi.fn(), upload: vi.fn(), deletePage: vi.fn() },
      decode: (src, _w, _h, onSize) => { sizes.set(src, onSize!); return new Promise(() => {}); },
      onImageSize,
    });
    const req = (id: string, src: string): AtlasRequest => ({ id, key: id, w: 40, h: 20, sources: [src], draw: vi.fn() });
    atlas.sync([req("a", "/a")], new Set(["a"]), 1, 1);
    atlas.tick();
    atlas.sync([req("b", "/b")], new Set(["b"]), 1, 1);
    atlas.tick(); // a 를 취소하고 b 시작
    sizes.get("/a")!({ w: 300, h: 100 });
    sizes.get("/b")!({ w: 200, h: 100 });
    atlas.sync([req("b", "/next")], new Set(["b"]), 1, 2);
    sizes.get("/b")!({ w: 500, h: 250 }); // 같은 id, 이전 세대
    expect(onImageSize.mock.calls).toEqual([["b", { w: 200, h: 100 }]]);
    atlas.dispose();
  });

  it("열쇠 불변·위치만 변경은 굽기 0, 열쇠 변경은 그 카드만", () => {
    const h = harness();
    const a = h.request("a"), b = h.request("b");
    h.sync([a, b]);
    expect(h.atlas.tick().baked).toBe(2);
    h.sync([{ ...a }, { ...b }]);
    expect(h.atlas.tick().baked).toBe(0);
    const moved = { ...a, x: 100, y: 200 };
    h.sync([moved, b]);
    expect(h.atlas.tick().baked).toBe(0);
    h.sync([{ ...moved, key: "new" }, b]);
    expect(h.atlas.tick().baked).toBe(1);
    expect(a.draw).toHaveBeenCalledTimes(2);
    expect(b.draw).toHaveBeenCalledTimes(1);
  });

  it.each([[0.1, 0.25], [0.3125, 0.25], [0.313, 0.5], [0.49, 0.5], [0.5, 0.5], [0.625, 0.625], [1.21, 1.21], [2.36, 2.36], [2.5, 2.5], [3, 2.5]])("배율 %s의 굽는 단계는 %s — 0.5 이상은 배율 그대로(상한 2.5)", (scale, tier) => {
    const h = harness();
    h.sync([h.request("a")], scale);
    h.atlas.tick();
    expect(h.atlas.lookup("a")?.tier).toBe(tier);
  });

  it("구운 영역은 들여쓰지 않고 그린 크기 그대로 — 텍스처 1점이 화면 1점에 맞게", () => {
    const h = harness();
    h.sync([h.request("a", 220, 200)], 1.21);
    h.atlas.tick();
    const r = h.atlas.lookup("a")!;
    expect(h.uploader.upload).toHaveBeenCalledWith(r.page, 0, 0, expect.anything(), Math.ceil(220 * 1.21), Math.ceil(200 * 1.21));
    expect([r.u0, r.v0, r.u1, r.v1]).toEqual([0, 0, 220 * 1.21 / 1024, 200 * 1.21 / 1024]);
  });

  it("보이는 카드 우선, 화면 밖은 1/4 단계", () => {
    const h = harness();
    const a = h.request("a", 40, 20, 5), b = h.request("b", 40, 20, 5);
    h.sync([a, b], 2, ["b"]);
    h.atlas.tick();
    expect(h.atlas.lookup("b")?.tier).toBe(2);
    expect(h.atlas.lookup("a")).toBeNull();
    h.atlas.tick();
    expect(h.atlas.lookup("a")?.tier).toBe(0.25);
  });

  it("4ms를 넘기는 단위는 최대 하나이고 업로드 픽셀도 상한 이내", () => {
    const h = harness({ uploadPx: 100 });
    h.sync([h.request("a", 5, 5, 3), h.request("b", 5, 5, 3), h.request("c", 5, 5, 3)]);
    expect(h.atlas.tick()).toMatchObject({ baked: 2, uploadedPx: 50, pending: 1 });
    expect(h.atlas.tick()).toMatchObject({ baked: 1, uploadedPx: 25, pending: 0 });
    const many = harness({ uploadPx: 100 });
    many.sync([many.request("a", 8, 8), many.request("b", 8, 8)]);
    expect(many.atlas.tick()).toMatchObject({ baked: 1, uploadedPx: 64 });
    expect(many.atlas.tick()).toMatchObject({ baked: 1, uploadedPx: 64 });
  });

  it("큰 카드의 띠는 프레임마다 하나, 전부 완성할 때까지 옛 영역 유지", () => {
    const h = harness({ uploadPx: 64, pageSize: 16 });
    const a = h.request("a", 16, 32);
    h.sync([a], 0.25);
    h.atlas.tick();
    const old = h.atlas.lookup("a");
    h.sync([a], 1);
    for (let i = 0; i < 8; i++) {
      expect(h.atlas.tick()).toMatchObject({ baked: 1, uploadedPx: 64 });
      if (i < 7) expect(h.atlas.lookup("a")).toBe(old);
    }
    expect(h.atlas.lookup("a")?.tier).toBe(1);
    expect(h.g.setTransform).toHaveBeenLastCalledWith(1, 0, 0, 1, 0, -28);
    expect(h.canvases.every((c) => c.width === 0 && c.height === 0)).toBe(true);
  });

  it("기본 4Mpx 상한에서도 큰 카드를 나누고 옛/새 텍스처를 함께 센다", () => {
    const h = harness();
    const a = h.request("a", 2048, 4096);
    h.sync([a], 0.25);
    h.atlas.tick();
    const before = h.atlas.textureBytes();
    h.sync([a]);
    expect(h.atlas.tick()).toMatchObject({ baked: 1, uploadedPx: 4 * 1024 * 1024, pending: 1 });
    expect(h.atlas.textureBytes()).toBe(before + 2048 * 4096 * 4);
    expect(h.atlas.textureBytes()).toBeLessThanOrEqual(128 * 1024 * 1024);
    expect(h.atlas.tick().pending).toBe(0);
    expect(h.atlas.textureBytes()).toBe(2048 * 4096 * 4);
  });

  it("자리 부족이면 화면 밖의 큰 단계부터 퇴출, 재등장하면 낮은 단계부터", () => {
    const h = harness({ pageSize: 4, textureBytes: 128 });
    const a = h.request("a", 2, 2, 5), b = h.request("b", 4, 4, 5), c = h.request("c", 4, 4, 5);
    h.sync([a], 2);
    h.atlas.tick();
    const aPage = h.atlas.lookup("a")!.page;
    h.sync([a, b], 1, ["b"]);
    h.atlas.tick();
    h.sync([a, b, c], 1, ["c"]);
    h.atlas.tick();
    expect(h.atlas.lookup("a")).toBeNull();
    expect(h.atlas.lookup("b")).not.toBeNull();
    expect(h.uploader.deletePage).toHaveBeenCalledWith(aPage);
    h.sync([a, b, c], 2, ["a"]);
    h.atlas.tick();
    expect(h.atlas.lookup("a")?.tier).toBe(0.25);
    expect(h.atlas.textureBytes()).toBeLessThanOrEqual(128);
  });

  it("화면 안 옛 그림은 예산 때문에 지우지 않고 실패를 호출자에게 알린다", () => {
    const h = harness({ pageSize: 4, textureBytes: 64 });
    const a = h.request("a", 4, 4);
    h.sync([a]); h.atlas.tick();
    const old = h.atlas.lookup("a");
    h.sync([{ ...a, key: "new" }]);
    expect(() => h.atlas.tick()).toThrow(/texture budget/);
    expect(h.atlas.lookup("a")).toBe(old);
    expect(h.atlas.textureBytes()).toBe(64);
  });

  it("화면 밖 자기 그림만 남아도 큰 단계를 버려 낮은 단계로 내려간다", () => {
    const h = harness({ pageSize: 4, textureBytes: 64 });
    const a = h.request("a", 4, 4);
    h.sync([a]); h.atlas.tick();
    h.sync([a], 1, []); h.atlas.tick();
    expect(h.atlas.lookup("a")?.tier).toBe(0.25);
    expect(h.atlas.textureBytes()).toBe(64);
  });

  it("디코드 동시 6, 굽는 폭으로 요청하고 구운 뒤 모든 비트맵 close", async () => {
    const h = harness();
    const pending = Array.from({ length: 9 }, () => deferred<ImageBitmap | null>());
    const images = pending.map(() => bitmap());
    h.decode.mockImplementation(() => pending[h.decode.mock.calls.length - 1].promise);
    const a = { ...h.request("a"), sources: pending.map((_, i) => `src${i}`) };
    h.sync([a]); h.atlas.tick();
    expect(h.decode).toHaveBeenCalledTimes(6);
    expect(h.decode).toHaveBeenCalledWith("src0", 40, 40);
    pending.slice(0, 6).forEach((p, i) => p.resolve(images[i]));
    await flush();
    expect(h.atlas.cpuBytes()).toBe(6 * 8 * 8 * 4);
    h.atlas.tick();
    expect(h.decode).toHaveBeenCalledTimes(9);
    pending.slice(6).forEach((p, i) => p.resolve(images[i + 6]));
    await flush();
    expect(h.atlas.tick().baked).toBe(1);
    for (const image of images) expect(image.close).toHaveBeenCalledTimes(1);
    expect(h.atlas.cpuBytes()).toBe(0);
  });

  it("reset 뒤 늦은 디코드는 닫고 다른 세대에 올리지 않는다", async () => {
    const h = harness();
    const pending = deferred<ImageBitmap | null>();
    h.decode.mockReturnValue(pending.promise);
    h.sync([{ ...h.request("a"), sources: ["src"] }]); h.atlas.tick();
    h.atlas.reset(2);
    const image = bitmap();
    pending.resolve(image); await flush();
    expect(image.close).toHaveBeenCalledTimes(1);
    expect(h.atlas.tick()).toEqual({ baked: 0, uploadedPx: 0, pending: 0 });
    expect(h.uploader.upload).not.toHaveBeenCalled();
    expect(h.atlas.textureBytes()).toBe(0);
    expect(h.atlas.cpuBytes()).toBe(0);
  });

  it("reset 중인 디코드도 실제 완료 전까지 동시량에 포함", async () => {
    const h = harness();
    const pending = deferred<ImageBitmap | null>();
    h.decode.mockReturnValue(pending.promise);
    const a = { ...h.request("a"), sources: Array.from({ length: 6 }, (_, i) => String(i)) };
    h.sync([a]); h.atlas.tick();
    h.sync([{ ...a, id: "b" }], 1, ["b"], 2); h.atlas.tick();
    expect(h.decode).toHaveBeenCalledTimes(6);
    pending.resolve(null); await flush(); h.atlas.tick();
    expect(h.decode).toHaveBeenCalledTimes(12);
  });

  it("디코드 실패·거절은 null로 draw에 전달", async () => {
    const h = harness();
    h.decode.mockRejectedValue(new Error("image failed"));
    const draw = vi.fn((_g, imageOf) => { expect(imageOf("src")).toBeNull(); });
    h.sync([{ ...h.request("a"), sources: ["src"], draw }]); h.atlas.tick();
    await flush(); h.atlas.tick();
    expect(draw).toHaveBeenCalledTimes(1);
  });

  it("CPU 상한을 넘는 비트맵은 즉시 닫고 굽기 전에 실패", async () => {
    const h = harness({ cpuBytes: 64 * 1024 * 1024 });
    const image = bitmap(4096, 4096);
    h.decode.mockResolvedValue(image);
    h.sync([{ ...h.request("a"), sources: ["src"] }]); h.atlas.tick();
    await flush();
    expect(image.close).toHaveBeenCalledTimes(1);
    expect(h.atlas.cpuBytes()).toBe(0);
    expect(() => h.atlas.tick()).toThrow(/requested dimensions/);
    expect(h.uploader.upload).not.toHaveBeenCalled();
  });

  it("굽는 동안 CPU 합계에 캔버스와 모든 비트맵이 함께 들어간다", async () => {
    const h = harness({ cpuBytes: 128 });
    const image = bitmap(4, 4);
    h.decode.mockResolvedValue(image);
    const draw = vi.fn(() => { expect(h.atlas.cpuBytes()).toBe(128); });
    h.sync([{ ...h.request("a", 4, 4), sources: ["src"], draw }]);
    h.atlas.tick(); await flush(); h.atlas.tick();
    expect(draw).toHaveBeenCalledTimes(1);
    expect(h.atlas.cpuBytes()).toBe(0);
    expect(h.atlas.cpuPeak()).toBe(128);
    h.atlas.reset(2);
    h.atlas.dispose();
    expect(h.atlas.cpuPeak()).toBe(128);
  });

  it("업로드 실패는 새 자원만 놓고 옛 그림을 보존한다", () => {
    const h = harness();
    const a = h.request("a");
    h.sync([a]); h.atlas.tick();
    const old = h.atlas.lookup("a");
    vi.mocked(h.uploader.upload).mockImplementationOnce(() => { throw new Error("upload failed"); });
    h.sync([{ ...a, key: "new" }]);
    expect(() => h.atlas.tick()).toThrow("upload failed");
    expect(h.atlas.lookup("a")).toBe(old);
    expect(h.atlas.cpuBytes()).toBe(0);
  });

  it("화면 밖 대기 중 새로 보이는 카드를 먼저 굽는다", async () => {
    const h = harness();
    const pending = deferred<ImageBitmap | null>();
    h.decode.mockReturnValue(pending.promise);
    const a = { ...h.request("a"), sources: ["slow"] }, b = h.request("b");
    h.sync([a], 1, []); h.atlas.tick();
    h.sync([a, b], 1, ["b"]); h.atlas.tick();
    expect(h.atlas.lookup("b")).not.toBeNull();
    const image = bitmap(); pending.resolve(image); await flush();
    h.atlas.dispose();
    expect(image.close).toHaveBeenCalled();
  });

  it("띠 사이 비트맵을 놓고, 내용 변경 중 남은 띠는 취소", async () => {
    const h = harness({ uploadPx: 16 });
    const images: ImageBitmap[] = [];
    h.decode.mockImplementation(async () => { const image = bitmap(2, 2); images.push(image); return image; });
    const a = { ...h.request("a", 4, 8), sources: ["src"] };
    h.sync([a]); h.atlas.tick(); await flush(); h.atlas.tick();
    expect(images[0].close).toHaveBeenCalledTimes(1);
    expect(h.atlas.lookup("a")).toBeNull();
    h.sync([{ ...a, key: "new", sources: [], h: 4 }]);
    expect(h.atlas.tick().pending).toBe(0);
    expect(h.atlas.lookup("a")).not.toBeNull();
    h.atlas.dispose(); h.atlas.dispose();
    expect(h.atlas.textureBytes()).toBe(0);
    expect(h.atlas.cpuBytes()).toBe(0);
    expect(h.atlas.tick().baked).toBe(0);
  });

  it("앞당겨 받은 그림으로 다음 tick에 여러 카드를 굽고 텍스처는 굽기 때 할당", async () => {
    const h = harness();
    const images = Array.from({ length: 6 }, () => bitmap());
    h.decode.mockImplementation(async (src) => images[Number(src)]);
    h.sync(images.map((_, i) => ({ ...h.request(String(i)), sources: [String(i)] })));
    expect(h.atlas.tick()).toMatchObject({ baked: 0, pending: 6 });
    expect(h.decode).toHaveBeenCalledTimes(6);
    expect(h.uploader.ensurePage).not.toHaveBeenCalled();
    await flush();
    expect(h.atlas.cpuBytes()).toBe(6 * 8 * 8 * 4);
    expect(h.atlas.tick()).toMatchObject({ baked: 6, pending: 0 });
    expect(h.decode).toHaveBeenCalledTimes(6);
    for (const image of images) expect(image.close).toHaveBeenCalledTimes(1);
    expect(h.atlas.cpuBytes()).toBe(0);
    expect(h.atlas.tick()).toEqual({ baked: 0, uploadedPx: 0, pending: 0 });
  });

  it("앞 카드가 디코드 대기여도 준비된 다음 카드를 먼저 굽는다", async () => {
    const h = harness();
    const slow = deferred<ImageBitmap | null>();
    h.decode.mockImplementation((src) => src === "slow" ? slow.promise : Promise.resolve(bitmap()));
    const a = { ...h.request("a"), sources: ["slow"] }, b = { ...h.request("b"), sources: ["fast"] };
    h.sync([a, b]); h.atlas.tick(); await flush();
    expect(h.atlas.tick()).toMatchObject({ baked: 1, pending: 1 });
    expect(h.atlas.lookup("a")).toBeNull();
    expect(h.atlas.lookup("b")).not.toBeNull();
    slow.resolve(bitmap()); await flush();
    expect(h.atlas.tick()).toMatchObject({ baked: 1, pending: 0 });
  });

  it("준비된 카드가 많아도 4ms 굽기·프레임 올리기 예산을 지킨다", async () => {
    const h = harness({ uploadPx: 100 });
    h.sync(["a", "b", "c"].map((id) => ({ ...h.request(id, 5, 5, 3), sources: [id] })));
    h.atlas.tick(); await flush();
    expect(h.atlas.tick()).toMatchObject({ baked: 2, uploadedPx: 50, pending: 1 });
    expect(h.atlas.tick()).toMatchObject({ baked: 1, uploadedPx: 25, pending: 0 });
    const pixels = harness({ uploadPx: 100 });
    pixels.sync(["a", "b"].map((id) => ({ ...pixels.request(id, 8, 8), sources: [id] })));
    pixels.atlas.tick(); await flush();
    expect(pixels.atlas.tick()).toMatchObject({ baked: 1, uploadedPx: 64 });
    expect(pixels.atlas.tick()).toMatchObject({ baked: 1, uploadedPx: 64, pending: 0 });
  });

  it("여러 카드 미리 받기도 디코드 합계는 6 이하, 빈 자리만 채운다", async () => {
    const h = harness();
    const pending = Array.from({ length: 12 }, () => deferred<ImageBitmap | null>());
    h.decode.mockImplementation((src) => pending[Number(src)].promise);
    h.sync(pending.map((_, i) => ({ ...h.request(String(i)), sources: [String(i)] })));
    h.atlas.tick(); h.atlas.tick();
    expect(h.decode).toHaveBeenCalledTimes(6);
    pending[1].resolve(bitmap()); await flush();
    expect(h.atlas.tick().baked).toBe(1);
    expect(h.decode).toHaveBeenCalledTimes(7);
    h.atlas.tick();
    expect(h.decode).toHaveBeenCalledTimes(7);
    h.atlas.dispose();
    pending.forEach((p) => p.resolve(null)); await flush();
  });

  it("미리 받기 대상은 현재 카드와 대기열 앞 8장으로 제한", async () => {
    const h = harness();
    h.sync(Array.from({ length: 20 }, (_, i) => ({ ...h.request(String(i), 4, 4, 5), sources: [String(i)] })));
    h.atlas.tick(); await flush();
    for (let i = 0; i < 3; i++) { expect(h.atlas.tick().baked).toBe(1); await flush(); }
    expect(h.decode.mock.calls.map(([src]) => Number(src))).toEqual(Array.from({ length: 12 }, (_, i) => i));
    h.atlas.dispose();
  });

  it.each(["key", "width", "tier", "remove"])("sync에서 %s 변경은 미리 받은 비트맵을 즉시 닫는다", async (change) => {
    const h = harness();
    const aImage = bitmap(), bImage = bitmap();
    h.decode.mockImplementation(async (src) => src === "a" ? aImage : bImage);
    const a = { ...h.request("a", 40, 20, 5), sources: ["a"] }, b = { ...h.request("b"), sources: ["b"] };
    h.sync([a, b]); h.atlas.tick(); await flush();
    expect(h.atlas.tick().baked).toBe(1);
    expect(bImage.close).not.toHaveBeenCalled();
    h.sync(change === "remove" ? [a] : [a, { ...b, key: change === "key" ? "new" : b.key, w: change === "width" ? 80 : b.w }], change === "tier" ? 2 : 1);
    expect(bImage.close).toHaveBeenCalledTimes(1);
    expect(h.atlas.cpuBytes()).toBe(0);
  });

  it.each(["change", "reset", "dispose"])("%s 뒤 늦은 미리 받기 결과는 버린다", async (action) => {
    const h = harness();
    const late = deferred<ImageBitmap | null>();
    h.decode.mockImplementation((src) => src === "b" ? late.promise : Promise.resolve(null));
    const a = { ...h.request("a"), sources: ["a"] }, b = { ...h.request("b"), sources: ["b"] };
    h.sync([a, b]); h.atlas.tick();
    if (action === "change") h.sync([a, { ...b, key: "new" }]);
    else if (action === "reset") h.atlas.reset(2);
    else h.atlas.dispose();
    const image = bitmap(); late.resolve(image); await flush();
    expect(image.close).toHaveBeenCalledTimes(1);
    expect(h.atlas.lookup("b")).toBeNull();
    expect(h.atlas.cpuBytes()).toBe(0);
    h.atlas.dispose();
  });

  it("CPU 예산 근처에서는 미리 받기만 멈추고 현재 카드부터 계속 처리", async () => {
    const h = harness({ cpuBytes: 128 });
    h.decode.mockImplementation(async () => bitmap(4, 4));
    h.sync(["a", "b", "c"].map((id) => ({ ...h.request(id, 4, 4), sources: [id] })));
    expect(() => h.atlas.tick()).not.toThrow();
    expect(h.decode).toHaveBeenCalledTimes(1);
    await flush();
    expect(h.atlas.cpuBytes()).toBe(64);
    for (let i = 0; i < 3; i++) {
      expect(h.atlas.tick()).toMatchObject({ baked: 1, pending: 2 - i });
      await flush();
      expect(h.atlas.cpuBytes()).toBeLessThanOrEqual(128);
    }
    expect(h.decode).toHaveBeenCalledTimes(3);
  });

  it("예상보다 큰 미리 받기 결과는 닫고 보류하며 throw하지 않는다", async () => {
    const h = harness({ cpuBytes: 1024 });
    const large = bitmap(16, 16);
    h.decode.mockResolvedValueOnce(bitmap(4, 4)).mockResolvedValueOnce(large);
    h.sync(["a", "b"].map((id) => ({ ...h.request(id, 4, 4), sources: [id] })));
    h.atlas.tick(); await flush();
    expect(large.close).toHaveBeenCalledTimes(1);
    expect(h.atlas.cpuBytes()).toBe(64);
    expect(() => h.atlas.tick()).not.toThrow();
    expect(h.atlas.lookup("a")).not.toBeNull();
    await flush();
    expect(h.atlas.tick()).toMatchObject({ baked: 1, pending: 0 });
  });

  it("현재 카드에 필요한 메모리는 미리 받은 그림부터 놓아 확보한다", async () => {
    const h = harness({ cpuBytes: 256 });
    const ahead = bitmap(4, 4);
    h.decode.mockResolvedValueOnce(bitmap(4, 4)).mockResolvedValueOnce(ahead).mockResolvedValueOnce(bitmap(5, 5));
    const a = { ...h.request("a", 4, 4, 5), sources: ["a"] }, b = { ...h.request("b", 4, 4), sources: ["b"] };
    h.sync([a, b]); h.atlas.tick(); await flush(); h.atlas.tick();
    expect(h.atlas.cpuBytes()).toBe(64);
    const c = { ...h.request("c", 5, 4), sources: ["c"] };
    h.sync([c, b]); h.atlas.tick(); await flush();
    expect(ahead.close).toHaveBeenCalledTimes(1);
    expect(h.atlas.cpuBytes()).toBe(100);
    expect(() => h.atlas.tick()).not.toThrow();
    expect(h.atlas.lookup("c")).not.toBeNull();
    h.atlas.dispose();
  });

  it("현재 카드의 모든 원본도 디코드 전 폭·높이와 동시 예약량을 제한한다", async () => {
    const h = harness({ cpuBytes: 256 });
    let reserved = 0, peakReserved = 0;
    const pending = Array.from({ length: 8 }, () => deferred<ImageBitmap | null>());
    h.decode.mockImplementation((src, width, height) => {
      const bytes = width * height * 4;
      reserved += bytes; peakReserved = Math.max(peakReserved, reserved + h.atlas.cpuBytes());
      return pending[Number(src)].promise.then((image) => { reserved -= bytes; return image; });
    });
    h.sync([{ ...h.request("a", 4, 4), sources: pending.map((_, i) => String(i)) }]);
    h.atlas.tick();
    expect(h.decode).toHaveBeenCalledTimes(6);
    expect(h.decode.mock.calls.every(([, w, height]) => w === 2 && height === 2)).toBe(true);
    pending.slice(0, 6).forEach((p) => p.resolve(bitmap(2, 2))); await flush();
    h.atlas.tick();
    expect(h.decode).toHaveBeenCalledTimes(8);
    pending.slice(6).forEach((p) => p.resolve(bitmap(2, 2))); await flush();
    expect(h.atlas.tick().pending).toBe(0);
    expect(peakReserved).toBeLessThanOrEqual(128);
    expect(h.atlas.cpuPeak()).toBe(192);
  });

  it("세로로 긴 원본은 높이 상한 안에서 디코드하고 즉시 놓은 비트맵도 최고점에 기록", async () => {
    const h = harness();
    h.decode.mockImplementation(async (_src, width, height) => bitmap(Math.min(width, 1), height));
    h.sync([{ ...h.request("a", 100, 3000), sources: ["1x100000000"] }]);
    h.atlas.tick(); await flush();
    expect(h.decode).toHaveBeenCalledWith("1x100000000", 100, 100);
    expect(h.atlas.cpuPeak()).toBe(400);
    h.atlas.dispose();
    expect(h.atlas.cpuBytes()).toBe(0);
    expect(h.atlas.cpuPeak()).toBe(400);
  });

  it("취소한 디코드의 예약량은 도착 전까지 남기고 새 작업은 그 뒤에 진행한다", async () => {
    const h = harness({ cpuBytes: 128 });
    const pending = deferred<ImageBitmap | null>();
    h.decode.mockReturnValueOnce(pending.promise).mockResolvedValue(bitmap(4, 4));
    const a = { ...h.request("a", 4, 4), sources: ["a"] }, b = { ...h.request("b", 4, 4), sources: ["b"] };
    h.sync([a]); h.atlas.tick();
    h.sync([b], 1, ["b"], 2); h.atlas.tick();
    expect(h.decode).toHaveBeenCalledTimes(1);
    pending.resolve(bitmap(4, 4)); await flush();
    expect(h.atlas.cpuPeak()).toBe(64);
    h.atlas.tick(); await flush();
    expect(h.atlas.tick().pending).toBe(0);
    expect(h.atlas.cpuPeak()).toBe(128);
  });

  it("높이 3000px 카드 두 장을 2배 띠로 구워도 직사각형 장으로 예산 안에 든다", () => {
    const h = harness();
    h.sync([h.request("a", 400, 3000), h.request("b", 400, 3000)], 2);
    let pending = 2;
    for (let i = 0; i < 10 && pending; i++) {
      const tick = h.atlas.tick(); pending = tick.pending;
      expect(tick.uploadedPx).toBeLessThanOrEqual(4 * 1024 * 1024);
    }
    expect(pending).toBe(0);
    expect(h.atlas.lookup("a")?.tier).toBe(2);
    expect(h.atlas.lookup("b")?.tier).toBe(2);
    expect([...h.pages.values()]).toEqual([{ width: 1024, height: 8192 }, { width: 1024, height: 8192 }]);
    expect(h.atlas.textureBytes()).toBe(64 * 1024 * 1024);
    expect(h.atlas.cpuPeak()).toBeLessThanOrEqual(64 * 1024 * 1024);
    expect(h.atlas.lookup("b")?.v1).toBe(6000 / 8192);
  });

  it.each(["reset", "dispose"])("%s는 이미 준비된 미리 받기 비트맵도 전부 닫는다", async (action) => {
    const h = harness();
    const images = [bitmap(), bitmap(), bitmap()];
    h.decode.mockImplementation(async (src) => images[Number(src)]);
    h.sync(images.map((_, i) => ({ ...h.request(String(i)), sources: [String(i)] })));
    h.atlas.tick(); await flush();
    expect(h.atlas.cpuBytes()).toBe(3 * 8 * 8 * 4);
    if (action === "reset") h.atlas.reset(2);
    else h.atlas.dispose();
    for (const image of images) expect(image.close).toHaveBeenCalledTimes(1);
    expect(h.atlas.cpuBytes()).toBe(0);
    expect(h.atlas.tick()).toEqual({ baked: 0, uploadedPx: 0, pending: 0 });
  });
});

function fakeGl(options: { compile?: boolean; link?: boolean; timer?: boolean } = {}) {
  let constant = 1;
  const values: Record<string, unknown> = {};
  const calls = new Map<string, ReturnType<typeof vi.fn>>();
  const loseContext = vi.fn(() => canvas.dispatchEvent(new Event("webglcontextlost", { cancelable: true })));
  const gl = new Proxy(values, {
    get(target, key: string) {
      if (key in target) return target[key];
      if (/^[A-Z0-9_]+$/.test(key)) { target[key] = constant++; return target[key]; }
      const fn = vi.fn((...args: unknown[]) => {
        if (key.startsWith("create") || key === "getUniformLocation") return {};
        if (key === "getShaderParameter") return options.compile !== false;
        // WebGL은 부착한 셰이더가 컴파일되지 않았을 때도 링크에 실패한다.
        if (key === "getProgramParameter") return options.compile !== false && options.link !== false;
        if (key === "getParameter") return args[0] === gl.MAX_TEXTURE_SIZE ? 8192 : false;
        if (key === "getExtension") return args[0] === "WEBGL_lose_context" ? { loseContext }
          : options.timer ? { TIME_ELAPSED_EXT: 900, GPU_DISJOINT_EXT: 901 } : null;
        if (key === "getQueryParameter") return args[1] === gl.QUERY_RESULT_AVAILABLE ? true : 2e6;
        if (key === "getError") return gl.NO_ERROR;
        return undefined;
      });
      calls.set(key, fn); target[key] = fn;
      return fn;
    },
  }) as unknown as WebGL2RenderingContext;
  const canvas = document.createElement("canvas");
  vi.spyOn(canvas, "getContext").mockReturnValue(gl);
  return { gl, canvas, loseContext, call: (name: string) => calls.get(name)! };
}
const camera = { z: 1, x: 0, y: 0, dpr: 2, width: 800, height: 600 };
const scene = (): GpuScene => ({
  cards: [{ id: "a", x: 0, y: 0, w: 40, h: 20, z: 1, radius: 4, border: [1, 0, 0, 1], borderWidth: 1, hidden: false }],
  lines: [{ points: new Float32Array([0, 0, 10, 10, 20, 10]), color: [1, 1, 1, 1], width: 2, dash: 4 }],
  rects: [], dots: [], quads: [],
});

it.each([undefined, { dimAlpha: .28, dragAlpha: .92 }])("renderer preserves default alpha or uses graph options %j", options => {
  const h = fakeGl(), renderer = createGpuRenderer(h.canvas, options)!;
  renderer.setScene(scene()); renderer.draw(camera, () => null);
  for (const [name, value] of [["dimAlpha", options?.dimAlpha ?? .07], ["dragAlpha", options?.dragAlpha ?? .4]] as const) {
    const uniforms = h.call("getUniformLocation");
    const index = uniforms.mock.calls.findIndex(args => args[1] === name);
    expect(index).toBeGreaterThanOrEqual(0);
    expect(h.call("uniform1f")).toHaveBeenCalledWith(uniforms.mock.results[index].value, value);
  }
  renderer.destroy();
});

it("soft owner rectangles preserve their blur on sparse updates and hide with their owner", () => {
  const h = fakeGl(), renderer = createGpuRenderer(h.canvas)!, s = scene();
  s.rects = [{ ...s.cards[0], owner: "a", under: true, soft: 18, fill: [0, 0, 0, .45], border: [0, 0, 0, 0], borderWidth: 0 }];
  renderer.setScene(s, true);
  const first = h.call("bufferData").mock.calls.find(args => args[1] instanceof Float32Array && args[1][5] === -18);
  expect(first).toBeDefined();
  void h.gl.bufferSubData;
  h.call("bufferSubData").mockClear();
  const rect = { ...s.rects[0], soft: 12 };
  renderer.setScene({ ...s, rects: [rect] }, true, { base: s.cards, cards: [s.cards[0]], rects: [rect], quads: [] });
  expect(h.call("bufferSubData").mock.calls.some(args => [...args[2]].includes(-12))).toBe(true);
  h.call("bufferSubData").mockClear(); renderer.setHidden("a");
  expect(h.call("bufferSubData").mock.calls.some(args => args[2][0] === 0 && args[2][1] === 0)).toBe(true);
  expect(h.call("shaderSource").mock.calls.some(args => args[1].includes("extent.x <= 0.0 || extent.y <= 0.0"))).toBe(true);
  renderer.destroy();
});

it("U13 sparse card commits do not read or encode 1999 unchanged cards", () => {
  const h = fakeGl(), renderer = createGpuRenderer(h.canvas)!, s = scene(), read = vi.fn(), readLine = vi.fn();
  s.cards = Array.from({ length: 2000 }, (_, i) => ({ ...s.cards[0], id: `c${i}`, x: i * 100, z: i, get w() { read(i); return 40; } }));
  s.lines = Array.from({ length: 780 }, (_, i) => ({ ...s.lines[0], get id() { readLine(); return String(i); } }));
  renderer.setScene(s, true); renderer.draw(camera, () => null);
  const changed = { ...s.cards[999], w: 70, h: 30 };
  const next = { ...s, cards: s.cards.map(c => c.id === changed.id ? changed : c) };
  read.mockClear(); readLine.mockClear(); h.call("bufferData").mockClear(); h.call("bufferSubData").mockClear();
  renderer.setScene(next, true, { base: s.cards, cards: [changed], rects: [], quads: [] });
  expect(read).not.toHaveBeenCalled(); expect(readLine).not.toHaveBeenCalled();
  expect(h.call("bufferData")).not.toHaveBeenCalled();
  expect(h.call("bufferSubData").mock.calls.reduce((n, c) => n + c[2].byteLength, 0)).toBeLessThanOrEqual(84);
  renderer.destroy();
});

it("U6 selection rank keeps unchanged card buffer slots", () => {
  const h = fakeGl(), renderer = createGpuRenderer(h.canvas)!, s = scene();
  s.cards = Array.from({ length: 2000 }, (_, i) => ({ ...s.cards[0], id: `c${i}`, x: i * 100, z: i }));
  renderer.setScene(s, true); renderer.draw(camera, () => null);
  h.call("bufferData").mockClear(); h.call("bufferSubData").mockClear();
  const next = { ...s, cards: [...s.cards.slice(1).map((card, i) => ({ ...card, z: i })), { ...s.cards[0], z: 1999, border: [1, 0, 1, 1] as [number, number, number, number] }] };
  renderer.setScene(next, true);
  expect(h.call("bufferData")).not.toHaveBeenCalled();
  expect(h.call("bufferSubData").mock.calls.map(call => [call[1], call[2].length])).toEqual([[0, 16]]);
  h.call("drawArraysInstanced").mockClear(); renderer.draw(camera, () => null);
  expect(h.call("drawArraysInstanced").mock.calls.slice(0, 2).map(call => call[3])).toEqual([1999, 1]);
  renderer.setSelectionPreview(new Set(["c1"]), null, ["c0", ...s.cards.slice(2).map(card => card.id), "c1"]);
  renderer.setSelectionPreview(null, null, []);
  h.call("drawArraysInstanced").mockClear(); renderer.draw(camera, () => null);
  expect(h.call("drawArraysInstanced").mock.calls.slice(0, 2).map(call => call[3])).toEqual([1999, 1]);
  renderer.destroy();
});

it("U6 connection patches skip unchanged tessellation and equal a full upload", () => {
  const h = fakeGl(), renderer = createGpuRenderer(h.canvas)!, s = scene();
  const read = vi.fn();
  s.lines = Array.from({ length: 780 }, (_, i) => ({ ...s.lines[0], get points() { read(i); return new Float32Array([i * 40, 0, i * 40 + 20, 10]); } }));
  renderer.setScene(s, true); read.mockClear(); void h.gl.bufferSubData;
  h.call("bufferData").mockClear(); h.call("bufferSubData").mockClear();
  const changed = s.lines.map((line, i) => i === 12 ? { ...line, points: new Float32Array([480, 5, 500, 10]) } : line);
  read.mockClear();
  const counts = renderer.setConnections(changed, [], true);
  expect(read).not.toHaveBeenCalled();
  expect(counts.lineUploadBytes).toBe(6 * 13 * 4);
  expect(h.call("bufferData")).not.toHaveBeenCalled();
  const patch = [...h.call("bufferSubData").mock.calls[0][2]];
  const full = fakeGl(), other = createGpuRenderer(full.canvas)!;
  other.setScene({ ...s, lines: changed });
  const data = full.call("bufferData").mock.calls.find(call => call[1]?.length === 780 * 6 * 13)![1];
  expect(patch).toEqual([...data.slice(12 * 6 * 13, 13 * 6 * 13)]);
  read.mockClear();
  expect(renderer.setConnections(changed, [], true).lineUploads).toBe(0); expect(read).not.toHaveBeenCalled();
  renderer.setPositions(new Map([["no-edge", { x: 12, y: 34 }]]));
  expect(renderer.setConnections(changed, [], true).lineUploads).toBe(0);
  // 양 끝이 잠시 겹쳐도 뒤의 779개 선 버퍼를 밀어 쓰지 않는다.
  h.call("bufferData").mockClear();
  const collapsed = changed.map((line, i) => i === 12 ? { ...line, points: new Float32Array([480, 5, 480, 5]) } : line);
  expect(renderer.setConnections(collapsed, [], true).lineUploadBytes).toBe(6 * 13 * 4);
  expect(h.call("bufferData")).not.toHaveBeenCalled();
  renderer.destroy(); other.destroy();
});

it("U2 확정은 같은 크기 버퍼의 바뀐 카드·선 부분만 쓰고 나머지 UV를 보존한다", () => {
  const h = fakeGl(), renderer = createGpuRenderer(h.canvas)!, s = scene();
  s.cards = Array.from({ length: 2000 }, (_, i) => ({ ...s.cards[0], id: `c${i}`, x: i * 100, z: i }));
  renderer.setScene(s); renderer.draw(camera, () => null);
  h.call("bufferData").mockClear(); h.call("bufferSubData").mockClear();
  const next = { ...s, cards: s.cards.map((card, i) => i === 999 ? { ...card, w: 90, h: 60 } : card) };
  expect(renderer.setScene(next, true)).toBe(false);
  expect(h.call("bufferData")).not.toHaveBeenCalled();
  expect(h.call("bufferSubData").mock.calls.map(call => [call[1], call[2].length])).toEqual([[999 * 64, 16]]);
  h.call("bufferSubData").mockClear();
  renderer.setScene({ ...next, lines: [{ ...next.lines[0], color: [1, 0, 0, 1] }] }, true);
  expect(h.call("bufferData")).not.toHaveBeenCalled();
  expect(h.call("bufferSubData")).toHaveBeenCalledTimes(1);
  renderer.setPositions(new Map([["c999", { x: 100000, y: 10 }]]));
  renderer.setHidden(new Set(["c999"])); renderer.setHidden(null);
  expect(h.call("bufferData")).not.toHaveBeenCalled();
  renderer.destroy();
});

it("U2 부분 확정은 앞 프레임의 숨김·hover·선택 예고를 남기지 않는다", () => {
  const h = fakeGl(), renderer = createGpuRenderer(h.canvas)!, s = scene();
  s.cards[0].border = [1, 0, 0, .1];
  s.cards[0].previewBorder = { on: [0, 1, 0, 1], off: [1, 0, 0, .1] };
  renderer.setScene(s); renderer.setHidden("a"); renderer.setHovered("a", [1, 1, 1, .3]);
  h.call("bufferData").mockClear(); h.call("bufferSubData").mockClear();
  renderer.setScene(s, true);
  expect(h.call("bufferData")).not.toHaveBeenCalled();
  expect(h.call("bufferSubData").mock.calls.some(call => call[1] === 8 && call[2][0] === 40 && call[2][1] === 20)).toBe(true);
  expect(h.call("bufferSubData").mock.calls.some(call => call[1] === 48 && call[2][1] === 0)).toBe(true);
  renderer.setSelectionPreview(new Set(["a"]), null, ["a"]); h.call("bufferSubData").mockClear();
  renderer.setScene(s, true);
  expect(h.call("bufferSubData").mock.calls.some(call => call[1] === 48 && call[2][1] === 0)).toBe(true);
  renderer.destroy();
});

it("선택 미리보기는 소유 조각까지 순서를 바꾸고 표시만 부분 쓰며 해제하면 복원한다", () => {
  const h = fakeGl(), renderer = createGpuRenderer(h.canvas)!, s = scene();
  s.lines = [];
  s.cards = ["a", "b", "c"].map((id, z) => ({ ...s.cards[0], id, z,
    previewBorder: { on: [1, 0, 1, 0.5] as [number, number, number, number], off: [1, 1, 1, 0.1] as [number, number, number, number] } }));
  s.rects = [{ x: 0, y: 0, w: 50, h: 30, radius: 2, borderWidth: 1, fill: [0, 0, 0, 1], border: [1, 1, 1, 1], owner: "a" }];
  renderer.setScene(s); renderer.draw(camera, () => null);
  h.call("bufferData").mockClear(); h.call("bufferSubData").mockClear();
  const drawn: number[] = []; let first = 0;
  h.call("vertexAttribPointer").mockImplementation((location: number, _size: number, _type: number, _normalized: boolean, _stride: number, offset: number) => { if (location === 1) first = offset / 64; });
  h.call("drawArraysInstanced").mockImplementation((_mode: number, _first: number, _count: number, instances: number) => {
    for (let i = 0; i < instances; i++) drawn.push(first + i);
  });
  expect(renderer.setSelectionPreview(new Set(["a"]), new Set(), ["b", "c", "a"])).toBeGreaterThan(0);
  renderer.draw(camera, () => null);
  expect(drawn).toEqual([2, 3, 0, 1]); // a의 몸통과 소유 조각 모두 앞 카드 뒤로
  expect(h.call("bufferData")).not.toHaveBeenCalled();
  expect(h.call("bufferSubData").mock.calls.every(call => [1, 4].includes(call[2].length))).toBe(true);
  expect(renderer.setSelectionPreview(new Set(["a"]), new Set(), ["b", "c", "a"])).toBe(0);
  drawn.length = 0;
  expect(renderer.setSelectionPreview(null, null, [])).toBeGreaterThan(0); renderer.draw(camera, () => null);
  expect(drawn).toEqual([0, 1, 2, 3]); expect(h.call("bufferData")).not.toHaveBeenCalled();
  renderer.destroy();
});

describe("gpuRenderer (기록하는 GL)", () => {
  it("지우개 예고는 전체 업로드 없이 바뀐 카드만 흐리고 다른 임시 표식과 독립 복원한다", () => {
    const h = fakeGl(), renderer = createGpuRenderer(h.canvas)!, s = scene();
    renderer.setScene(s); void h.gl.bufferSubData;
    h.call("bufferData").mockClear(); h.call("bufferSubData").mockClear();
    expect(renderer.setErasing(new Set(["a"]))).toBeGreaterThan(0);
    expect(renderer.setErasing(new Set(["a"]))).toBe(0);
    renderer.setResultExport(new Set(["a"]));
    h.call("bufferSubData").mockClear();
    renderer.setErasing();
    expect(h.call("bufferSubData").mock.calls.every(call => (call[2][0] & 8) === 0 && (call[2][0] & 4) === 4)).toBe(true);
    expect(renderer.setResultExport(new Set(["a"]))).toBe(0);
    expect(h.call("bufferData")).not.toHaveBeenCalled();
    renderer.destroy();
  });
  it("Windows 끌기 표식은 몸통·소유 조각만 흐리고 숨김·선택·위치·UV 갱신 뒤에도 남는다", () => {
    const h = fakeGl(), renderer = createGpuRenderer(h.canvas)!, s = scene();
    s.cards[0].dim = true;
    s.cards.push({ ...s.cards[0], id: "still", z: 2, dim: false });
    s.rects.push({ owner: "a", under: true, x: -2, y: -2, w: 44, h: 24, radius: 2, fill: [0, 0, 0, .2], border: [0, 0, 0, 0], borderWidth: 0 });
    s.quads.push({ id: "label", owner: "a", hideLow: true, x: 0, y: -20, w: 40, h: 16 });
    renderer.setScene(s); void h.gl.bufferSubData;
    h.call("bufferData").mockClear(); h.call("bufferSubData").mockClear();
    expect(renderer.setResultExport(new Set(["a"]))).toBe(3);
    expect(h.call("bufferSubData").mock.calls.map(call => [call[1], [...call[2]]])).toEqual([[24, [4]], [88, [6]], [152, [5]]]);
    renderer.setHidden(new Set(["a"])); renderer.setHidden(null);
    renderer.setPositions(new Map([["a", { x: 100, y: 100 }]]));
    renderer.setHovered("a", [1, 1, 1, .3]); renderer.setSelectionPreview(new Set(["a"]), new Set(), ["still", "a"]);
    renderer.draw(camera, () => null);
    expect(renderer.setResultExport(new Set(["a"]))).toBe(0);
    h.call("bufferSubData").mockClear();
    expect(renderer.setResultExport()).toBe(3);
    expect(h.call("bufferSubData").mock.calls.map(call => [call[1], [...call[2]]])).toEqual([[24, [0]], [88, [2]], [152, [1]]]);
    expect(h.call("bufferData")).not.toHaveBeenCalled();
    renderer.destroy();
  });

  it("100개 선·점 중 바뀐 구간만 올리며 멀리 떨어진 두 변경 사이를 쓰지 않는다", () => {
    const h = fakeGl(), renderer = createGpuRenderer(h.canvas)!, s = scene();
    s.lines = Array.from({ length: 100 }, (_, i) => ({ ...s.lines[0], points: new Float32Array([i * 40, 0, i * 40 + 20, 0]) }));
    s.dots = Array.from({ length: 100 }, (_, i) => ({ x: i * 40, y: 0, r: 4, fill: [1, 1, 1, 1], border: [0, 0, 0, 1] }));
    renderer.setScene(s); void h.gl.bufferSubData;
    h.call("bufferData").mockClear(); h.call("bufferSubData").mockClear();
    const lines = s.lines.map((line, i) => i === 42 || i === 88 ? { ...line, points: new Float32Array([i * 40, 10, i * 40 + 20, 0]) } : line);
    const dots = s.dots.map((dot, i) => i === 42 ? { ...dot, y: 10 } : dot);
    expect(renderer.setConnections(lines, dots)).toEqual({ lineUploads: 2, lineUploadBytes: 2 * 6 * 13 * 4, dotUploads: 1, dotUploadBytes: 16 * 4 });
    expect(h.call("bufferData")).not.toHaveBeenCalled();
    expect(h.call("bufferSubData").mock.calls.map(call => [call[1], call[2].byteLength])).toEqual([
      [42 * 6 * 13 * 4, 6 * 13 * 4], [88 * 6 * 13 * 4, 6 * 13 * 4], [42 * 16 * 4, 16 * 4],
    ]);
    expect(renderer.setConnections(lines, dots)).toEqual({ lineUploads: 0, lineUploadBytes: 0, dotUploads: 0, dotUploadBytes: 0 });
    renderer.destroy();
  });

  it("테두리 없는 몸통의 선택 미리보기는 굵기 0을 보존한다", () => {
    const h = fakeGl(), renderer = createGpuRenderer(h.canvas)!, s = scene();
    s.cards[0] = { ...s.cards[0], borderWidth: 0, border: [0, 0, 0, 0], previewBorder: { on: [0, 0, 0, 0], off: [0, 0, 0, 0] } };
    renderer.setScene(s); void h.gl.bufferSubData; h.call("bufferSubData").mockClear();
    renderer.setSelectionPreview(new Set(["a"]), new Set(), ["a"]);
    expect(h.call("bufferSubData").mock.calls.filter(call => call[1] === 5 * 4)).toEqual([]);
    renderer.destroy();
  });

  it.each([false, true])("그룹 선택만 바꾸면 틀의 색·굵기만 쓰고 카드·접힌 면은 보존한다: collapsed=%s", collapsed => {
    const h = fakeGl(), renderer = createGpuRenderer(h.canvas)!, s = scene();
    s.rects = [{ group: "g", x: -10, y: -20, w: 200, h: 100, radius: 8, borderWidth: 1,
      fill: [0, 0, 0, collapsed ? .92 : .1], border: [1, 1, 1, .45],
      previewBorder: { on: [1, .5, .5, 1], off: [1, 1, 1, .45] } }];
    renderer.setScene(s);
    void h.gl.bufferSubData;
    h.call("bufferData").mockClear(); h.call("bufferSubData").mockClear();
    expect(renderer.setSelectionPreview(null, new Set(["g"]), [])).toBe(collapsed ? 2 : 3);
    const writes = h.call("bufferSubData").mock.calls.map(call => [call[1], [...call[2]]]);
    expect(writes).toContainEqual([5 * 4, [2]]);
    expect(writes).toContainEqual([12 * 4, [1, .5, .5, 1]]);
    expect(writes.map(write => write[0]).sort()).toEqual((collapsed ? [20, 48] : [20, 44, 48]).sort());
    expect(renderer.setSelectionPreview(null, new Set(["g"]), [])).toBe(0);
    h.call("bufferSubData").mockClear();
    renderer.setGroups(new Map([["g", { x: 100, y: 120, w: 210, h: 110 }]]));
    expect(renderer.setSelectionPreview(null, new Set(["g"]), [])).toBe(0);
    expect(h.call("bufferSubData").mock.calls.map(call => [call[1], [...call[2]]])).toEqual([[0, [100, 120, 210, 110]]]);
    h.call("bufferSubData").mockClear();
    expect(renderer.setSelectionPreview(null, new Set(), [])).toBe(collapsed ? 2 : 3);
    expect(h.call("bufferSubData").mock.calls[0][2][0]).toBe(1);
    expect(h.call("bufferData")).not.toHaveBeenCalled();
    renderer.destroy();
  });

  it("연결선·끝점은 전용 버퍼만 쓰고 줄어듦·0·점선 누적 초기화와 그룹 틀 4칸 갱신을 보존한다", () => {
    const h = fakeGl(), renderer = createGpuRenderer(h.canvas)!, s = scene();
    s.rects.push({ group: "g", x: -10, y: -20, w: 200, h: 100, radius: 8, borderWidth: 1, fill: [0, 0, 0, .1], border: [1, 1, 1, .4] });
    renderer.setScene(s);
    const buffers = h.call("createBuffer").mock.results.map(result => result.value);
    const uploads: { buffer: unknown; data: Float32Array }[] = [];
    h.call("bufferData").mockImplementation((_target, data) => uploads.push({ buffer: h.call("bindBuffer").mock.calls.at(-1)![1], data: data.slice() }));
    const line = { ...s.lines[0], points: new Float32Array([0, 0, 0, 0, 10, 0, 20, 0]) };
    const dot = { x: 10, y: 0, r: 5, fill: [1, 1, 1, 1] as [number, number, number, number], border: [0, 0, 0, 1] as [number, number, number, number] };
    const counts = renderer.setConnections([line, { ...line, points: new Float32Array([20, 0, 30, 0]) }], [dot, { ...dot, x: 20 }]);
    expect(counts).toEqual({ lineUploads: 1, lineUploadBytes: 18 * 13 * 4, dotUploads: 1, dotUploadBytes: 2 * 16 * 4 });
    expect(uploads.map(u => u.buffer)).toEqual([buffers[3], buffers[4]]);
    expect([uploads[0].data[5], uploads[0].data[6 * 13 + 5], uploads[0].data[12 * 13 + 5]]).toEqual([0, 10, 0]);
    const camera = { x: 0, y: 0, z: 1, dpr: 1, width: 800, height: 600 };
    void h.gl.drawArrays; void h.gl.bufferSubData;
    h.call("drawArrays").mockClear(); renderer.draw(camera, () => null);
    expect(h.call("drawArrays").mock.calls.map(call => call[2])).toEqual([6, 18]);
    renderer.setConnections([{ ...line, points: new Float32Array([0, 0, 10, 0]) }], [dot]);
    h.call("drawArrays").mockClear(); renderer.draw(camera, () => null);
    expect(h.call("drawArrays").mock.calls.map(call => call[2])).toEqual([6, 6]);
    expect(renderer.setConnections([], [])).toEqual({ lineUploads: 1, lineUploadBytes: 0, dotUploads: 1, dotUploadBytes: 0 });
    h.call("drawArrays").mockClear(); renderer.draw(camera, () => null);
    expect(h.call("drawArrays").mock.calls.map(call => call[2])).toEqual([6]);
    expect(renderer.setConnections([], []).lineUploads).toBe(0);
    uploads.length = 0; h.call("bufferSubData").mockClear();
    const moved = new Map([["g", { x: 100, y: 80, w: 300, h: 220 }]]);
    expect(renderer.setGroups(moved)).toBe(1);
    expect(h.call("bindBuffer").mock.calls.at(-1)![1]).toBe(buffers[1]);
    expect(h.call("bufferSubData").mock.calls.map(call => [call[1], [...call[2]]])).toEqual([[0, [100, 80, 300, 220]]]);
    expect(renderer.setGroups(moved)).toBe(0); expect(uploads).toEqual([]);
    renderer.setGroups(new Map([["g", { x: -10, y: -20, w: 200, h: 100 }]]));
    expect([...h.call("bufferSubData").mock.calls.at(-1)![2]]).toEqual([-10, -20, 200, 100]);
    renderer.destroy();
  });
  it("GPU 이동은 소유 조각 x/y만 쓰며 절대 좌표 반복·숨김·hover·앞 카드 순서를 보존한다", () => {
    const h = fakeGl(), renderer = createGpuRenderer(h.canvas)!;
    const s = scene();
    s.cards[0].border = [1, 1, 1, 0.1];
    s.cards.push({ ...s.cards[0], id: "front", x: 12, y: 12, z: 2 });
    s.rects.push({ owner: "a", x: -6, y: -5, w: 52, h: 32, radius: 4, borderWidth: 0, border: [0, 0, 0, 0], fill: [0, 0, 0, 0.2], under: true });
    s.quads.push({ owner: "a", id: "label", x: 0, y: -20, w: 40, h: 12 });
    renderer.setScene(s); void h.gl.bufferSubData;
    const sub = h.call("bufferSubData"); h.call("bufferData").mockClear();
    renderer.setHidden(new Set(["a"])); renderer.setHovered("a", [1, 1, 1, 0.3]); sub.mockClear();
    expect(renderer.setPositions(new Map([["a", { x: 100, y: 60 }]]))).toBe(1);
    expect(sub.mock.calls.map(call => [call[1], [...call[2]]])).toEqual([[0, [94, 55]], [64, [100, 60]], [128, [100, 40]]]);
    sub.mockClear(); expect(renderer.setPositions(new Map([["a", { x: 100, y: 60 }]]))).toBe(0);
    expect(sub).not.toHaveBeenCalled();
    for (let i = 0; i < 20; i++) renderer.setPositions(new Map([["a", { x: 100 + i / 10, y: 60 }]]));
    sub.mockClear(); renderer.setPositions(new Map([["a", { x: 0, y: 0 }]]));
    expect(sub.mock.calls.map(call => [...call[2]])).toEqual([[-6, -5], [0, 0], [0, -20]]);
    sub.mockClear(); renderer.setHidden(null);
    expect(sub.mock.calls.map(call => call[1] % 64)).toEqual([8, 8, 8]); // 크기만 복원
    expect(h.call("bufferData")).not.toHaveBeenCalled(); renderer.destroy();
  });

  it("3차 GPU 올림 테두리는 색 4칸만 쓰고 같은 카드·선택 강조는 보존한다", () => {
    const h = fakeGl(), renderer = createGpuRenderer(h.canvas)!;
    const s = scene(); s.cards[0].border = [1, 1, 1, 0.1];
    s.cards.push({ ...s.cards[0], id: "selected", border: [1, 0, 0, 0.5], z: 2 });
    renderer.setScene(s); void h.gl.bufferSubData;
    h.call("bufferData").mockClear(); const sub = h.call("bufferSubData"); sub.mockClear();
    expect(renderer.setHovered("a", [0.7, 0.4, 1, 0.3])).toBe(true);
    expect(sub).toHaveBeenCalledTimes(1); expect(sub.mock.calls[0][1]).toBe(12 * 4);
    expect(sub.mock.calls[0][2]).toHaveLength(4);
    expect(renderer.setHovered("a", [0.7, 0.4, 1, 0.3])).toBe(false); expect(sub).toHaveBeenCalledTimes(1);
    renderer.setHovered("selected", [1, 0, 0, 0.3]); expect(sub).toHaveBeenCalledTimes(2); // 이전 카드 색 복원만
    expect(sub.mock.calls[1][2][3]).toBeCloseTo(0.1);
    expect(h.call("bufferData")).not.toHaveBeenCalled(); renderer.destroy();
  });

  it("상자 밖 그림은 몸통 밑에 두고 이름표 축소 하한은 셰이더 자료로 넘긴다", () => {
    const h = fakeGl(), renderer = createGpuRenderer(h.canvas)!, s = scene();
    s.quads.push({ id: "shadow", owner: "a", under: true, x: -18, y: -18, w: 76, h: 60 },
      { id: "label", owner: "a", x: 0, y: -34, w: 70, h: 26, minScreenScale: .75 });
    renderer.setScene(s);
    const data = h.call("bufferData").mock.calls[1][1] as Float32Array;
    expect(Array.from({ length: data.length / 16 }, (_, i) => data[i * 16])).toEqual([-18, 0, 0]);
    expect(data[2 * 16 + 7]).toBe(.75);
    void h.gl.bufferSubData;
    h.call("bufferSubData").mockClear();
    s.cards[0].border = [1, 1, 1, .1]; renderer.setScene(s);
    renderer.setHovered("a", [1, 1, 1, .3]);
    expect(h.call("bufferSubData").mock.calls[0][1]).toBe((16 + 12) * 4); // 아래 그림이 아닌 몸통의 색
    const vertex = h.call("shaderSource").mock.calls.map(c => c[1]).find(s => s.includes("float scale = max(camera.x, style.w)"));
    expect(vertex).toContain("origin.y -= (box.w + 8.0) * (scale - camera.x)");
    renderer.destroy();
  });
  it.each([{ compile: false }, { link: false }])("셰이더 실패는 null, 만든 자원 해제 %s", (options) => {
    const h = fakeGl(options);
    expect(createGpuRenderer(h.canvas)).toBeNull();
    expect(h.call("deleteProgram")).toHaveBeenCalled();
    expect(h.call("deleteShader")).toHaveBeenCalled();
  });

  it("WebGL2 없음·생성 예외는 null", () => {
    const canvas = document.createElement("canvas");
    const get = vi.spyOn(canvas, "getContext").mockReturnValue(null);
    expect(createGpuRenderer(canvas)).toBeNull();
    get.mockImplementation(() => { throw new Error("unavailable"); });
    expect(createGpuRenderer(canvas)).toBeNull();
  });

  it("카메라만 바꾸면 버퍼 업로드 0, 새 UV가 오면 그 영역만 갱신", () => {
    const h = fakeGl();
    const renderer = createGpuRenderer(h.canvas)!;
    renderer.setScene(scene());
    renderer.ensurePage(1, 64);
    const region = { page: 1, u0: 0, v0: 0, u1: 0.5, v1: 0.5, tier: 1 };
    renderer.draw(camera, () => region);
    expect(h.canvas.width).toBe(1600); expect(h.canvas.height).toBe(1200);
    h.call("bufferData").mockClear(); h.call("bufferSubData").mockClear();
    renderer.draw({ ...camera, z: 0.5, x: 100, y: -50 }, () => ({ ...region }));
    expect(h.call("bufferData")).not.toHaveBeenCalled();
    expect(h.call("bufferSubData")).not.toHaveBeenCalled();
    renderer.draw(camera, () => ({ ...region, u1: 0.75 }));
    expect(h.call("bufferSubData")).toHaveBeenCalledTimes(1);
    expect(h.call("drawArraysInstanced")).toHaveBeenCalled();
    renderer.destroy();
    expect(renderer.textureBytes()).toBe(0);
    expect(h.call("deleteBuffer")).toHaveBeenCalledTimes(5);
    expect(h.call("deleteVertexArray")).toHaveBeenCalledTimes(4);
  });

  it("setHidden — 덧판 카드 한 장만 크기 0 으로 감추고 되살린다(버퍼 전체 다시 올림 없음)", () => {
    const h = fakeGl();
    const renderer = createGpuRenderer(h.canvas)!;
    const s = scene();
    s.cards.push({ ...s.cards[0], id: "b", x: 50, w: 30, h: 15, z: 2 });
    renderer.setScene(s);
    void h.gl.bufferSubData; // 기록 함수는 처음 읽을 때 생긴다
    h.call("bufferData").mockClear(); h.call("bufferSubData").mockClear();
    renderer.setHidden("b");
    expect(h.call("bufferData")).not.toHaveBeenCalled();
    const sub = h.call("bufferSubData");
    expect(sub).toHaveBeenCalledTimes(1);
    expect(sub.mock.calls[0][1]).toBe((1 * 16 + 2) * 4); // 카드 칸 1(b)의 w·h 자리
    expect([...(sub.mock.calls[0][2] as Float32Array)]).toEqual([0, 0]);
    sub.mockClear();
    renderer.setHidden("b"); // 같은 카드면 아무것도 안 함
    expect(sub).not.toHaveBeenCalled();
    renderer.setHidden(null);
    expect(sub).toHaveBeenCalledTimes(1);
    expect([...(sub.mock.calls[0][2] as Float32Array)]).toEqual([30, 15]); // 원래 크기로 되살림
  });

  it("숨김 집합은 바뀐 카드만 갱신하고 모델 교체 뒤에도 다시 적용할 수 있다", () => {
    const h = fakeGl(), renderer = createGpuRenderer(h.canvas)!;
    const s = scene(); s.cards.push({ ...s.cards[0], id: "b", x: 50, w: 30, h: 15, z: 2 });
    renderer.setScene(s); void h.gl.bufferSubData;
    h.call("bufferSubData").mockClear(); h.call("bufferData").mockClear();
    renderer.setHidden(new Set(["a", "b"])); expect(h.call("bufferSubData")).toHaveBeenCalledTimes(2);
    expect(h.call("bufferData")).not.toHaveBeenCalled();
    h.call("bufferSubData").mockClear(); renderer.setHidden(new Set(["b"]));
    expect(h.call("bufferSubData")).toHaveBeenCalledTimes(1);
    renderer.setScene(s); h.call("bufferSubData").mockClear(); renderer.setHidden(new Set(["b"]));
    expect(h.call("bufferSubData")).toHaveBeenCalledTimes(1);
  });

  it("숨긴 카드 제외, 그룹·그룹 이름표→선→카드→포트 순서", () => {
    const h = fakeGl();
    const renderer = createGpuRenderer(h.canvas)!;
    const s = scene();
    s.cards.push({ ...s.cards[0], id: "hidden", hidden: true });
    s.rects.push({ x: 0, y: 0, w: 40, h: 40, radius: 2, borderWidth: 1, fill: [0, 0, 0, 0], border: [1, 1, 1, 1] });
    s.dots.push({ x: 10, y: 10, r: 3, fill: [1, 1, 1, 1], border: [0, 0, 0, 1] });
    s.quads.push({ id: "label", x: 0, y: 0, w: 20, h: 10 });
    renderer.setScene(s);
    const lookup = vi.fn((_id: string) => null);
    renderer.draw(camera, lookup);
    expect(lookup.mock.calls.map((c) => c[0])).toEqual(["label", "a"]);
    const shapeOrders = h.call("drawArraysInstanced").mock.invocationCallOrder;
    const lineOrder = h.call("drawArrays").mock.invocationCallOrder[1];
    expect(shapeOrders).toHaveLength(3);
    expect(shapeOrders[0]).toBeLessThan(lineOrder);
    expect(lineOrder).toBeLessThan(shapeOrders[1]);
  });

  it("컨텍스트 상실은 한 번 알리고 복구 이벤트 뒤에도 draw 금지", () => {
    const h = fakeGl();
    const onContextLost = vi.fn();
    const renderer = createGpuRenderer(h.canvas, { onContextLost })!;
    renderer.setScene(scene());
    const event = new Event("webglcontextlost", { cancelable: true });
    h.canvas.dispatchEvent(event);
    h.canvas.dispatchEvent(new Event("webglcontextlost"));
    h.canvas.dispatchEvent(new Event("webglcontextrestored"));
    expect(event.defaultPrevented).toBe(true);
    expect(onContextLost).toHaveBeenCalledTimes(1);
    expect(renderer.lost()).toBe(true);
    renderer.draw(camera, () => null);
    expect(h.call("drawArrays")).toBeUndefined();
    renderer.destroy(); renderer.destroy();
    expect(h.call("deleteProgram")).toHaveBeenCalledTimes(3);
  });

  it("destroy 즉시 작업·콜백을 막고 다음 그리기 뒤 별도 작업에서 한 번만 놓는다", () => {
    vi.useFakeTimers();
    const frames: FrameRequestCallback[] = [];
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => frames.push(cb));
    const h = fakeGl();
    const onContextLost = vi.fn();
    const renderer = createGpuRenderer(h.canvas, { onContextLost })!;
    try {
      renderer.destroy(); renderer.destroy();
      h.canvas.dispatchEvent(new Event("webglcontextlost"));
      renderer.ensurePage(1, 64);
      expect(h.call("createTexture")).toBeUndefined();
      expect(h.call("deleteProgram")).toHaveBeenCalledTimes(3);
      vi.advanceTimersByTime(0);
      expect(h.loseContext).not.toHaveBeenCalled();
      frames.forEach(cb => cb(0));
      expect(h.loseContext).not.toHaveBeenCalled();
      vi.advanceTimersByTime(0);
      expect(h.loseContext).toHaveBeenCalledTimes(1);
      vi.runAllTimers();
      expect(h.loseContext).toHaveBeenCalledTimes(1);
      expect(onContextLost).not.toHaveBeenCalled();
      expect(renderer.lost()).toBe(false);
    } finally { vi.useRealTimers(); }
  });

  it("그리기가 멎어도 빠른 반복 종료의 해제 대기는 제한되고 재진입한 컨텍스트는 지킨다", () => {
    vi.useFakeTimers();
    const frames: FrameRequestCallback[] = [];
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => frames.push(cb));
    try {
      const boards = Array.from({ length: 20 }, () => fakeGl());
      for (const h of boards) createGpuRenderer(h.canvas)!.destroy();
      const waiting = boards.filter(h => !h.loseContext.mock.calls.length);
      expect(waiting.length).toBeGreaterThan(0);
      expect(waiting.length).toBeLessThanOrEqual(4);
      const last = boards.at(-1)!;
      const active = createGpuRenderer(last.canvas)!;
      frames.at(-1)!(0); // 취소된 프레임이 늦게 와도 새 렌더러는 살아 있어야 한다.
      vi.runAllTimers();
      expect(last.loseContext).not.toHaveBeenCalled();
      active.destroy();
      vi.runAllTimers();
      for (const h of boards) expect(h.loseContext).toHaveBeenCalledTimes(1);
    } finally { vi.useRealTimers(); }
  });

  it("링크 성공 시 개별 조회 없이 텍스처 한도는 한 번, 할당 오류는 매번 검사한다", () => {
    const h = fakeGl(), renderer = createGpuRenderer(h.canvas)!;
    renderer.ensurePage(1, 64);
    renderer.ensurePage(2, 128);
    expect(h.call("getShaderParameter")).toBeUndefined();
    expect(h.call("getProgramParameter")).toHaveBeenCalledTimes(3);
    expect(h.call("getParameter")).toHaveBeenCalledTimes(1);
    expect(() => renderer.ensurePage(3, 32, 8193)).toThrow(RangeError);
    h.call("getError").mockReturnValueOnce(h.gl.OUT_OF_MEMORY);
    expect(() => renderer.ensurePage(3, 32)).toThrow("GPU texture allocation failed");
    expect(h.call("deleteTexture")).toHaveBeenCalledTimes(1);
    expect(h.call("getError")).toHaveBeenCalledTimes(3);
    renderer.destroy();
  });

  it("투명 몸통은 텍스처 자리를 남기고 채움·테두리만 없앤다", () => {
    const h = fakeGl();
    const renderer = createGpuRenderer(h.canvas)!;
    const s = scene();
    s.cards[0].transparentBody = true;
    renderer.setScene(s);
    const data = h.call("bufferData").mock.calls[1][1] as Float32Array;
    expect([...data.slice(0, 4)]).toEqual([s.cards[0].x, s.cards[0].y, s.cards[0].w, s.cards[0].h]);
    expect(data[5]).toBe(0);
    expect([...data.slice(8, 16)]).toEqual(Array(8).fill(0));
    renderer.destroy();
  });

  it("owner 조각은 해당 카드 바로 뒤에 들어가고 숨김·복원도 함께 한다", () => {
    const h = fakeGl();
    const renderer = createGpuRenderer(h.canvas)!;
    const s = scene();
    s.cards.push({ ...s.cards[0], id: "b", x: 20, z: 2 }, { ...s.cards[0], id: "hidden", hidden: true });
    s.rects.push({ owner: "a", x: 11, y: 0, w: 30, h: 20, radius: 0, borderWidth: 1, fill: [0, 0, 0, 0], border: [1, 1, 1, 1] });
    s.selection = [{ ...s.rects[0], owner: "b", x: 21 }];
    s.quads.push(
      { id: "group", x: -10, y: 0, w: 20, h: 10 },
      { id: "badge-b", owner: "b", x: 22, y: 0, w: 20, h: 10 },
      { id: "badge-a", owner: "a", x: 12, y: 0, w: 20, h: 10, hideLow: true },
      { id: "badge-hidden", owner: "hidden", x: 99, y: 0, w: 20, h: 10 },
    );
    renderer.setScene(s);
    const data = h.call("bufferData").mock.calls[1][1] as Float32Array;
    expect(Array.from({ length: data.length / 16 }, (_, i) => data[i * 16])).toEqual([-10, 0, 11, 12, 20, 21, 22]);
    expect(data[3 * 16 + 6]).toBe(1);
    renderer.draw(camera, () => null);
    const orders = h.call("drawArraysInstanced").mock.invocationCallOrder;
    expect(orders[0]).toBeLessThan(h.call("drawArrays").mock.invocationCallOrder[1]);
    expect(h.call("drawArrays").mock.invocationCallOrder[1]).toBeLessThan(orders[1]);
    h.call("bufferSubData").mockClear(); h.call("bufferData").mockClear();
    renderer.setHidden("a");
    expect(h.call("bufferSubData").mock.calls.map((c) => c[1])).toEqual([1, 2, 3].map((i) => (i * 16 + 2) * 4));
    expect(h.call("bufferSubData").mock.calls.map((c) => [...c[2] as Float32Array])).toEqual([[0, 0], [0, 0], [0, 0]]);
    h.call("bufferSubData").mockClear();
    renderer.setHidden(null);
    expect(h.call("bufferSubData").mock.calls.map((c) => [...c[2] as Float32Array])).toEqual([[40, 20], [30, 20], [20, 10]]);
    h.call("bufferSubData").mockClear();
    renderer.setLowLod(true); renderer.draw(camera, () => null);
    expect(h.call("bufferSubData")).not.toHaveBeenCalled();
    expect(h.call("bufferData")).not.toHaveBeenCalled();
  });

  it("카드 500장·선택·서로 다른 장의 배지도 한 묶음으로 그리고 카메라 이동은 재업로드하지 않는다", () => {
    const h = fakeGl();
    const renderer = createGpuRenderer(h.canvas)!;
    const s = scene(); s.cards = []; s.lines = [];
    for (let i = 0; i < 500; i++) {
      const id = `c${i}`;
      s.cards.push({ ...scene().cards[0], id, z: i });
      s.rects.push({ owner: id, x: 0, y: 0, w: 40, h: 20, radius: 2, fill: [0, 0, 0, 0], border: [1, 1, 1, 1], borderWidth: 1 });
      s.quads.push({ owner: id, id: `badge${i}`, x: 0, y: 0, w: 10, h: 10 });
    }
    renderer.setScene(s);
    renderer.ensurePage(1, 64); renderer.ensurePage(2, 64);
    const lookup = (id: string) => ({ page: id.startsWith("badge") ? 2 : 1, u0: 0, v0: 0, u1: 1, v1: 1, tier: 1 });
    renderer.draw(camera, lookup);
    expect(h.call("drawArraysInstanced").mock.calls.map((c) => c[3])).toEqual([1500]);
    const uv = h.call("bufferSubData").mock.calls[0][2] as Float32Array;
    expect([uv[4], uv[9], uv[14], uv[19]]).toEqual([0, -1, 1, 0]);
    h.call("bufferData").mockClear(); h.call("bufferSubData").mockClear(); h.call("drawArraysInstanced").mockClear();
    renderer.draw({ ...camera, x: 10 }, lookup);
    expect(h.call("drawArraysInstanced")).toHaveBeenCalledTimes(1);
    expect(h.call("bufferSubData")).not.toHaveBeenCalled();
    expect(h.call("bufferData")).not.toHaveBeenCalled();
  });

  it("텍스처는 밉맵 없이 할당 크기로 세고 128MiB 초과 전에 거절", () => {
    const h = fakeGl();
    const renderer = createGpuRenderer(h.canvas)!;
    renderer.ensurePage(0, 4096); renderer.ensurePage(1, 4096);
    expect(renderer.textureBytes()).toBe(128 * 1024 * 1024);
    expect(() => renderer.ensurePage(2, 1)).toThrow(/budget/);
    expect(h.call("texStorage2D").mock.calls.every((c) => c[1] === 1)).toBe(true);
    renderer.deletePage(0);
    expect(renderer.textureBytes()).toBe(64 * 1024 * 1024);
    expect(renderer.texturePeak()).toBe(128 * 1024 * 1024);
    renderer.destroy();
    expect(renderer.textureBytes()).toBe(0);
    expect(renderer.texturePeak()).toBe(128 * 1024 * 1024);
  });

  it("텍스처 8장 경계에서만 묶음을 나누고 순서·슬롯을 유지한다", () => {
    const h = fakeGl();
    const renderer = createGpuRenderer(h.canvas)!;
    const s = scene(); s.lines = [];
    s.cards = Array.from({ length: 10 }, (_, i) => ({ ...s.cards[0], id: String(i), z: i }));
    renderer.setScene(s);
    for (let i = 0; i < 10; i++) renderer.ensurePage(i, 16);
    renderer.draw(camera, (id) => ({ page: Number(id), u0: 0, v0: 0, u1: 1, v1: 1, tier: 1 }));
    expect(h.call("drawArraysInstanced").mock.calls.map((c) => c[3])).toEqual([8, 2]);
    const uv = h.call("bufferSubData").mock.calls[0][2] as Float32Array;
    expect(Array.from({ length: 10 }, (_, i) => uv[i * 5 + 4])).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 0, 1]);
  });

  it("직사각형 텍스처의 할당·올리기 경계는 폭과 높이를 따로 쓴다", () => {
    const h = fakeGl();
    const renderer = createGpuRenderer(h.canvas)!;
    renderer.ensurePage(0, 1024, 8192);
    expect(renderer.textureBytes()).toBe(32 * 1024 * 1024);
    expect(h.call("texStorage2D").mock.calls[0].slice(-2)).toEqual([1024, 8192]);
    const canvas = document.createElement("canvas"); canvas.width = 10; canvas.height = 10;
    expect(() => renderer.upload(0, 0, 6000, canvas, 10, 10)).not.toThrow();
    expect(() => renderer.upload(0, 1020, 0, canvas, 10, 10)).toThrow(/upload/);
    expect(() => renderer.ensurePage(0, 8192, 1024)).toThrow(/size changed/);
    expect(() => renderer.ensurePage(1, 1, 8193)).toThrow(/size unsupported/);
  });

  it.each([false, true].flatMap(timer => [30, 3].map(frames => ({ timer, frames }))))("GPU 측정 timer=$timer, 요청한 $frames 프레임 수만큼 결과 반환", async ({ timer, frames }) => {
    const callbacks = new Map<number, FrameRequestCallback>();
    let id = 0;
    vi.stubGlobal("requestAnimationFrame", (fn: FrameRequestCallback) => { callbacks.set(++id, fn); return id; });
    vi.stubGlobal("cancelAnimationFrame", (n: number) => callbacks.delete(n));
    const h = fakeGl({ timer });
    const renderer = createGpuRenderer(h.canvas)!;
    renderer.setScene(scene()); renderer.draw(camera, () => null);
    const result = renderer.timeGpu(frames);
    for (let i = 0; i < 40 && callbacks.size; i++) {
      const [key, fn] = [...callbacks][0]; callbacks.delete(key); fn(i * 16);
    }
    const times = await result;
    expect(times).toHaveLength(frames);
    expect(times.every(Number.isFinite)).toBe(true);
    if (timer) expect(times).toEqual(Array(frames).fill(2));
    else expect(h.call("finish")).toHaveBeenCalledTimes(frames * 2);
    expect(callbacks.size).toBe(0);
  });

  it.each(["disjoint", "timeout"])("한 번 난 %s 표본은 버리고 다시 재어 30개를 채운다(그 한 번으로 잠그지 않는다)", async (failure) => {
    const callbacks = new Map<number, FrameRequestCallback>();
    let id = 0, clock = 0;
    vi.stubGlobal("requestAnimationFrame", (fn: FrameRequestCallback) => { callbacks.set(++id, fn); return id; });
    vi.stubGlobal("cancelAnimationFrame", (n: number) => callbacks.delete(n));
    vi.spyOn(performance, "now").mockImplementation(() => clock);
    const h = fakeGl({ timer: true });
    const renderer = createGpuRenderer(h.canvas)!;
    renderer.setScene(scene()); renderer.draw(camera, () => null);
    const result = renderer.timeGpu(30);
    const step = () => { const [key, fn] = [...callbacks][0]; callbacks.delete(key); fn(clock); };
    step(); step(); step();
    if (failure === "disjoint") h.call("getParameter").mockImplementationOnce((key) => key === 901);
    if (failure === "timeout") { h.call("getQueryParameter").mockImplementationOnce(() => false); clock += 1001; }
    for (let i = 0; i < 80 && callbacks.size; i++) step();
    const times = await result;
    expect(times).toHaveLength(30);
    expect(times.every(Number.isFinite)).toBe(true);
    expect(h.call("deleteQuery")).toHaveBeenCalledTimes(h.call("createQuery").mock.calls.length);
  });

  it.each(["disjoint", "timeout", "nonfinite", "destroy", "lost", "draw"])("정상 표본 2개 뒤 %s가 계속되면(disjoint·timeout 은 버린 것이 요청 수를 넘으면) 부분 배열 대신 거부하고 질의를 해제한다", async (failure) => {
    const callbacks = new Map<number, FrameRequestCallback>();
    let id = 0, clock = 0;
    vi.stubGlobal("requestAnimationFrame", (fn: FrameRequestCallback) => { callbacks.set(++id, fn); return id; });
    vi.stubGlobal("cancelAnimationFrame", (n: number) => callbacks.delete(n));
    vi.spyOn(performance, "now").mockImplementation(() => clock);
    const h = fakeGl({ timer: true });
    const renderer = createGpuRenderer(h.canvas)!;
    renderer.setScene(scene()); renderer.draw(camera, () => null);
    const result = renderer.timeGpu(30);
    const rejected = expect(result).rejects.toThrow();
    const step = () => { const [key, fn] = [...callbacks][0]; callbacks.delete(key); fn(clock); };
    step(); step(); step();
    if (failure === "disjoint") h.call("getParameter").mockImplementation((key) => key === 901);
    if (failure === "timeout") { h.call("getQueryParameter").mockReturnValue(false); clock = 1001; }
    if (failure === "nonfinite") h.call("getQueryParameter").mockImplementation((_, key) => key === h.gl.QUERY_RESULT_AVAILABLE ? true : Infinity);
    if (failure === "destroy") renderer.destroy();
    else if (failure === "lost") h.canvas.dispatchEvent(new Event("webglcontextlost", { cancelable: true }));
    else {
      if (failure === "draw") vi.spyOn(renderer, "draw").mockImplementation(() => { throw new Error("draw failed"); });
      // disjoint·timeout 은 버리고 다시 재므로, 계속되면 버린 것이 30개를 넘을 때 거부한다(timeout 은 걸음마다 1초 넘게 흐른다)
      for (let i = 0; i < 200 && callbacks.size; i++) {
        if (failure === "timeout") clock += 1001;
        step();
      }
    }
    await rejected;
    if (failure === "destroy") {
      expect(callbacks.size).toBe(1); // 컨텍스트 해제 예약만 남고 측정은 중단됐다.
      const samples = h.call("createQuery").mock.calls.length;
      step();
      expect(h.call("createQuery")).toHaveBeenCalledTimes(samples);
    }
    expect(callbacks.size).toBe(0);
    expect(h.call("deleteQuery")).toHaveBeenCalledTimes(h.call("createQuery").mock.calls.length);
  });

  it("앞 검사가 도는 중 새 검사가 오면(씬 전환) 앞 것을 취소하고 새로 잰다 — 새 검사를 거부해 잠그지 않는다", async () => {
    const callbacks = new Map<number, FrameRequestCallback>();
    let id = 0;
    vi.stubGlobal("requestAnimationFrame", (fn: FrameRequestCallback) => { callbacks.set(++id, fn); return id; });
    vi.stubGlobal("cancelAnimationFrame", (n: number) => callbacks.delete(n));
    const h = fakeGl({ timer: true });
    const renderer = createGpuRenderer(h.canvas)!;
    renderer.setScene(scene()); renderer.draw(camera, () => null);
    const first = renderer.timeGpu(30);
    const firstDone = expect(first).rejects.toThrow(/cancelled/);
    const second = renderer.timeGpu(30);
    for (let i = 0; i < 80 && callbacks.size; i++) { const [key, fn] = [...callbacks][0]; callbacks.delete(key); fn(i * 16); }
    await firstDone;
    expect(await second).toHaveLength(30);
  });

  it("질의를 낸 지 1초가 넘어 결과가 온 표본은 버리고 다시 잰다 — 늦은 값(7ms)이 표본에 섞이지 않는다", async () => {
    const callbacks = new Map<number, FrameRequestCallback>();
    let id = 0, clock = 0;
    vi.stubGlobal("requestAnimationFrame", (fn: FrameRequestCallback) => { callbacks.set(++id, fn); return id; });
    vi.stubGlobal("cancelAnimationFrame", (n: number) => callbacks.delete(n));
    vi.spyOn(performance, "now").mockImplementation(() => clock);
    const h = fakeGl({ timer: true });
    const renderer = createGpuRenderer(h.canvas)!;
    renderer.setScene(scene()); renderer.draw(camera, () => null);
    const result = renderer.timeGpu(30);
    const step = () => { const [key, fn] = [...callbacks][0]; callbacks.delete(key); fn(clock); };
    step(); step(); step();
    const base = h.call("getQueryParameter").getMockImplementation()!;
    clock += 1100; // 이번 질의는 1.1초 뒤에야 결과가 왔다
    h.call("getQueryParameter").mockImplementationOnce((q: unknown, key: unknown) => (key === h.gl.QUERY_RESULT_AVAILABLE ? true : base(q, key)))
      .mockImplementationOnce(() => 7e6);
    for (let i = 0; i < 80 && callbacks.size; i++) step();
    const times = await result;
    expect(times).toHaveLength(30);
    expect(times).not.toContain(7);
  });

  it("유효 표본이 늦게(질의마다 1초 가까이) 와도 전체 10초가 지나면 거부한다(느린 GPU)", async () => {
    const callbacks = new Map<number, FrameRequestCallback>();
    let id = 0, clock = 0;
    vi.stubGlobal("requestAnimationFrame", (fn: FrameRequestCallback) => { callbacks.set(++id, fn); return id; });
    vi.stubGlobal("cancelAnimationFrame", (n: number) => callbacks.delete(n));
    vi.spyOn(performance, "now").mockImplementation(() => clock);
    const h = fakeGl({ timer: true });
    const renderer = createGpuRenderer(h.canvas)!;
    renderer.setScene(scene()); renderer.draw(camera, () => null);
    const result = renderer.timeGpu(30);
    const rejected = expect(result).rejects.toThrow(/too slow/);
    for (let i = 0; i < 100 && callbacks.size; i++) { clock += 900; const [key, fn] = [...callbacks][0]; callbacks.delete(key); fn(clock); }
    await rejected;
  });

  it("측정할 프레임 수·그림이 유효하지 않으면 거부한다", async () => {
    const h = fakeGl();
    const renderer = createGpuRenderer(h.canvas)!;
    await expect(renderer.timeGpu(30)).rejects.toThrow();
    renderer.setScene(scene()); renderer.draw(camera, () => null);
    for (const frames of [0, -1, 1.5, NaN, Infinity]) await expect(renderer.timeGpu(frames)).rejects.toThrow();
    renderer.destroy();
    await expect(renderer.timeGpu(30)).rejects.toThrow();
  });

  it("타이머 대체 측정도 유한하지 않은 벽시계 표본이면 거부한다", async () => {
    const callbacks: FrameRequestCallback[] = [];
    vi.stubGlobal("requestAnimationFrame", (fn: FrameRequestCallback) => { callbacks.push(fn); return 1; });
    vi.stubGlobal("cancelAnimationFrame", () => { callbacks.length = 0; });
    const h = fakeGl();
    const renderer = createGpuRenderer(h.canvas)!;
    renderer.setScene(scene()); renderer.draw(camera, () => null);
    vi.spyOn(performance, "now").mockReturnValue(NaN);
    const result = renderer.timeGpu(30);
    const rejected = expect(result).rejects.toThrow(/samples/);
    callbacks.shift()!(0); callbacks.shift()!(16);
    await rejected;
    expect(callbacks).toHaveLength(0);
  });
});


it.each([1, 8])("U8b %i changing long lines and edge add/remove only upload their slots", async moving => {
  const { buildGpuConnections } = await import("../src/features/canvas/gpu/gpuScene");
  const h = fakeGl(), renderer = createGpuRenderer(h.canvas)!, s = scene();
  let paths = Array.from({ length: 780 }, (_, i) => ({ id: `e${i}`, d: `M 284 440 C 5570 440, 5570 ${10520+i}, 10856 ${10520+i}`, cls: "scene-edge" }));
  let geometry = buildGpuConnections({ lines: paths, dots: [], curveTolerance: .5 });
  renderer.setScene({ ...s, ...geometry }, true);
  const sizes = new Set<number>();
  for (const y of [1000, 3000, 18000, 400, 24000, 10520]) {
    paths = paths.map((path, i) => i >= 12 && i < 12 + moving ? { ...path, d: `M 284 440 C 5570 440, 5570 ${y}, 10856 ${y}` } : path);
    geometry = buildGpuConnections({ lines: paths, dots: [], curveTolerance: .5 }, geometry);
    sizes.add(geometry.lines[12].points.length);
    h.call("bufferData").mockClear(); void h.gl.bufferSubData; h.call("bufferSubData").mockClear();
    const writes = renderer.setConnections(geometry.lines, [], true);
    expect.soft(h.call("bufferData")).not.toHaveBeenCalled();
    expect.soft(writes.lineUploadBytes).toBeLessThanOrEqual(moving * 512 * 6 * 13 * 4);
    expect.soft(writes.lineUploads).toBeLessThanOrEqual(moving * 2);
  }
  expect(sizes.size).toBeGreaterThan(2);
  for (const next of [paths.filter(path => path.id !== "e3"), [...paths, { id: "new", d: "M 0 0 C 10 0, 10 10, 20 10", cls: "scene-edge" }]]) {
    geometry = buildGpuConnections({ lines: next, dots: [], curveTolerance: .5 }, geometry);
    h.call("bufferData").mockClear();
    const writes = renderer.setConnections(geometry.lines, [], true);
    expect.soft(h.call("bufferData")).not.toHaveBeenCalled();
    expect.soft(writes.lineUploadBytes).toBeLessThanOrEqual(moving * 512 * 6 * 13 * 4);
    expect.soft(writes.lineUploads).toBeLessThanOrEqual(3);
  }
  renderer.destroy();
});


it("U8b slot relocation, reuse, reordering and overflow draw exactly the full-upload vertices", () => {
  const h = fakeGl();
  const data = new Map<unknown, Float32Array>(), vaoBuffers = new Map<unknown, unknown>();
  let bound: unknown, vao: unknown, drawn: number[] = [];
  h.gl.bindBuffer(h.gl.ARRAY_BUFFER, null); h.call("bindBuffer").mockImplementation((_target, buffer) => { bound = buffer; });
  h.gl.bindVertexArray(null); h.call("bindVertexArray").mockImplementation(value => { vao = value; });
  h.gl.vertexAttribPointer(0, 2, h.gl.FLOAT, false, 52, 0);
  h.call("vertexAttribPointer").mockImplementation((_index, _size, _type, _normalized, stride) => { if (stride === 52) vaoBuffers.set(vao, bound); });
  h.gl.bufferData(h.gl.ARRAY_BUFFER, 0, h.gl.DYNAMIC_DRAW);
  h.call("bufferData").mockImplementation((_target, value) => data.set(bound, typeof value === "number" ? new Float32Array(value / 4) : new Float32Array(value)));
  h.gl.bufferSubData(h.gl.ARRAY_BUFFER, 0, new Float32Array());
  h.call("bufferSubData").mockImplementation((_target, offset, values) => data.get(bound)!.set(values, offset / 4));
  h.gl.drawArrays(h.gl.TRIANGLES, 0, 0);
  h.call("drawArrays").mockImplementation((_mode, first, count) => {
    const values = data.get(vaoBuffers.get(vao)); if (!values) return;
    for (let i = first * 13; i < (first + count) * 13; i += 13)
      if (values[i + 6]) drawn.push(...values.subarray(i, i + 13)); // only zero-width slot padding is omitted
  });
  const renderer = createGpuRenderer(h.canvas)!, base = scene();
  const line = (id: string, segments: number) => ({ ...base.lines[0], id,
    points: new Float32Array(Array.from({ length: segments + 1 }, (_, i) => [i * 3, i % 3]).flat()) });
  const a = line("a", 2), b = line("b", 3), c = line("c", 4);
  const compare = (lines: typeof base.lines) => {
    drawn = []; renderer.draw(camera, () => null);
    const full = fakeGl(), other = createGpuRenderer(full.canvas)!;
    other.setScene({ ...base, lines, cards: [] });
    const expected = full.call("bufferData").mock.calls.map(call => call[1]).find(value => value instanceof Float32Array && value.length && value.length % 78 === 0);
    expect(drawn).toEqual(expected ? [...expected] : []);
    other.destroy();
  };
  renderer.setScene({ ...base, lines: [a, b, c] }, true); compare([a, b, c]);
  const grown = line("a", 90);
  for (const lines of [[grown, b, c], [grown, c], [c, line("new", 1), grown], [c, a]]) {
    h.call("bufferData").mockClear();
    renderer.setConnections(lines, [], true); expect(h.call("bufferData")).not.toHaveBeenCalled(); compare(lines);
  }
  const huge = line("huge", 3500); h.call("bufferData").mockClear();
  renderer.setConnections([c, a, huge], [], true);
  expect(h.call("bufferData")).toHaveBeenCalledTimes(1); // spare page exhausted: a new page only
  compare([c, a, huge]);
  renderer.setConnections([], [], true); compare([]);
  renderer.setScene(base); // leaving unified mode also releases overflow pages
  renderer.destroy();
  expect(h.call("deleteBuffer").mock.calls.length).toBe(h.call("createBuffer").mock.calls.length);
  expect(h.call("deleteVertexArray").mock.calls.length).toBe(h.call("createVertexArray").mock.calls.length);
});

it("U9 marquee preview and committed selection do not upload the whole scene", async () => {
  const { buildGpuScene, patchGpuSceneSelection } = await import("../src/features/canvas/gpu/gpuScene");
  const entries = Array.from({ length: 200 }, (_, i) => ({ card: { id: `u9-${i}`, kind: ["text", "generation", "comfy", "head"][i % 4], x: i * 300, y: 0 }, w: 200, h: 130 }));
  const input = { cards: entries, reserveSelection: true, selected: new Set<string>(), glow: new Set<string>(), offServer: new Set<string>(),
    boardDraw: { kinds: new Set(entries.map(e => e.card.kind)), build: (c: {id: string}) => ({ id: c.id, kind: "text", text: "synthetic", x: 0, y: 0, w: 200, h: 130 }), sources: () => [], draw() {} },
    build: { logo: "" }, listKind: () => null, variantCount: () => 0, folderChip: () => undefined, refTypeLabel: () => "Image", linkedPorts: () => "", lines: [], dots: [], groups: [] };
  const h = fakeGl(), renderer = createGpuRenderer(h.canvas)!;
  let model = buildGpuScene(input as never), options = input;
  renderer.setScene(model, true); h.call("bufferData").mockClear();
  let sceneUploads = 0;
  const order = entries.map(e => e.card.id);
  for (const selected of [new Set(order.slice(0, 40)), new Set(order.slice(0, 80)), new Set<string>()]) {
    renderer.setSelectionPreview(selected, null, order);
    const next = patchGpuSceneSelection(model, options as never, selected, order);
    sceneUploads += Number(renderer.setScene(next, true));
    options = { ...options, selected }; model = next;
  }
  expect(sceneUploads).toBe(0); expect(h.call("bufferData")).not.toHaveBeenCalled();
  renderer.destroy();
});

it("U23b selecting different cards never assembles untouched GPU bodies", async () => {
  const { buildGpuScene, patchGpuSceneSelection, gpuScenePatch } = await import("../src/features/canvas/gpu/gpuScene");
  const entries = Array.from({ length: 2000 }, (_, i) => ({ card: { id: `s${i}`, kind: "text", x: i * 300, y: 0 }, w: 200, h: 130 }));
  let options = { cards: entries, reserveSelection: true, selected: new Set<string>(), glow: new Set<string>(), offServer: new Set<string>(),
    boardDraw: { kinds: new Set(["text"]), build: (c: { id: string }) => ({ id: c.id, kind: "text", text: "test", x: 0, y: 0, w: 200, h: 130 }), sources: () => [], draw() {} },
    build: { logo: "" }, listKind: () => null, variantCount: () => 0, folderChip: () => undefined, refTypeLabel: () => "Image", linkedPorts: () => "", lines: [], dots: [], groups: [] };
  const h = fakeGl(), renderer = createGpuRenderer(h.canvas)!, read = vi.fn();
  let model = buildGpuScene(options as never); renderer.setScene(model, true);
  for (const selected of [new Set(["s0", "s1"]), new Set(["s2", "s3"]), new Set<string>()]) {
    const order = [...entries].sort((a, b) => Number(selected.has(a.card.id)) - Number(selected.has(b.card.id))).map(c => c.card.id);
    const next = patchGpuSceneSelection(model, options as never, selected, order);
    for (const card of next.cards) if (!selected.has(card.id) && !options.selected.has(card.id)) {
      const radius = card.radius;
      Object.defineProperty(card, "radius", { configurable: true, enumerable: true, get: () => { read(); return radius; } });
    }
    read.mockClear(); h.call("bufferData").mockClear();
    renderer.setScene(next, true, gpuScenePatch(next));
    expect(read).not.toHaveBeenCalled(); expect(h.call("bufferData")).not.toHaveBeenCalled();
    options = { ...options, selected }; model = next;
  }
  renderer.destroy();
});

it("U23b reordered sparse fragments draw the full-assembly vertices, including transparent bodies and overflow", () => {
  const record = () => {
    const h = fakeGl(), data = new Map<unknown, Float32Array>();
    let bound: unknown, shape: unknown, offset = 0; const drawn: number[] = [];
    h.gl.bindBuffer(h.gl.ARRAY_BUFFER, null);
    h.call("bindBuffer").mockImplementation((_target, buffer) => { bound = buffer; });
    h.gl.bufferData(h.gl.ARRAY_BUFFER, 0, h.gl.DYNAMIC_DRAW);
    h.call("bufferData").mockImplementation((_target, value) => data.set(bound, typeof value === "number" ? new Float32Array(value / 4) : new Float32Array(value)));
    h.gl.bufferSubData(h.gl.ARRAY_BUFFER, 0, new Float32Array());
    h.call("bufferSubData").mockImplementation((_target, at, value) => data.get(bound)!.set(value, at / 4));
    h.gl.vertexAttribPointer(1, 4, h.gl.FLOAT, false, 64, 0);
    h.call("vertexAttribPointer").mockImplementation((location, _size, _type, _normalized, stride, at) => {
      if (location === 1 && stride === 64) { shape = bound; offset = at / 4; }
    });
    h.gl.drawArraysInstanced(h.gl.TRIANGLES, 0, 6, 0);
    h.call("drawArraysInstanced").mockImplementation((_mode, _first, _count, instances) => {
      const values = data.get(shape)!;
      for (let i = offset; i < offset + instances * 16; i += 16) if (values[i + 2] && values[i + 3]) drawn.push(...values.subarray(i, i + 16));
    });
    return { h, renderer: createGpuRenderer(h.canvas)!, drawn };
  };
  const live = record(), base = scene(); base.lines = [];
  base.cards = ["a", "b", "c"].map((id, z) => ({ ...base.cards[0], id, z, x: z * 10, selectionSlots: 3, transparentBody: id === "b" }));
  live.renderer.setScene(base, true);
  let previous = base;
  for (const [order, count] of [[['b', 'c', 'a'], 1], [['c', 'a', 'b'], 1], [['a', 'b', 'c'], 4]] as const) {
    const cards = order.map((id, z) => ({ ...base.cards.find(c => c.id === id)!, z }));
    const rects = Array.from({ length: count }, (_, i) => ({ owner: order[2], x: -10, y: i * 3, w: 20, h: 2, radius: 1,
      fill: [1, 0, 0, 1] as [number, number, number, number], border: [0, 1, 0, 1] as [number, number, number, number], borderWidth: 1, under: i === 0 }));
    const next = { ...base, cards, rects };
    live.renderer.setSelectionPreview(new Set([order[2]]), null, order);
    live.renderer.setScene(next, true, { base: previous.cards, cards, rects, quads: [], order: cards });
    live.drawn.length = 0; live.renderer.draw(camera, () => null);
    const full = record(); full.renderer.setScene(next, true); full.renderer.draw(camera, () => null);
    expect(live.drawn).toEqual(full.drawn);
    full.renderer.destroy(); previous = next;
  }
  live.renderer.destroy();
});

it("U9 preview reads only selection changes after its initial baseline", () => {
  const h = fakeGl(), renderer = createGpuRenderer(h.canvas)!, s = scene(), read = vi.fn(), readLine = vi.fn();
  s.cards = Array.from({ length: 2000 }, (_, i) => ({ ...s.cards[0], id: `p${i}`, z: i,
    get previewBorder() { read(i); return { on: [1, 0, 0, 1] as [number, number, number, number], off: s.cards[0]?.border ?? [1, 0, 0, 1] as [number, number, number, number] }; } }));
  const order = s.cards.map(c => c.id); renderer.setScene(s, true);
  renderer.setSelectionPreview(new Set(), null, order); read.mockClear();
  renderer.setSelectionPreview(new Set(["p5"]), null, order);
  expect(read).toHaveBeenCalled(); expect(read.mock.calls.every(([i]) => i === 5)).toBe(true);
  read.mockClear(); renderer.setSelectionPreview(new Set(["p5"]), null, order); expect(read).not.toHaveBeenCalled();
  renderer.setSelectionPreview(null, null, []); renderer.destroy();
});

it("U13 settled atlas patches bake only changed requests and retain latest readiness", () => {
  const h = harness(), reads = vi.fn(() => 40);
  const requests = Array.from({ length: 2000 }, (_, i) => ({ ...h.request(String(i)), get w() { return reads(); } }));
  h.sync(requests);
  for (let i = 0; i < 2000 && h.atlas.tick().pending; i++) { /* drain bounded batches */ }
  const before = h.atlas.lookup("0");
  const changed = { ...requests[999], key: "edited", w: 80 };
  reads.mockClear();
  expect(h.atlas.patch([changed], new Set(["999"]), new Set(["999"]), 1, 1)).toBe(true);
  expect(h.atlas.isReady(changed)).toBe(false);
  expect(h.atlas.tick().baked).toBe(1);
  expect(reads).not.toHaveBeenCalled(); expect(h.atlas.lookup("0")).toBe(before);
  expect(h.atlas.isReady(changed)).toBe(true); expect(h.atlas.isReady(requests[999])).toBe(false);
  expect(h.atlas.patch([changed], new Set(), new Set(), 2, 1)).toBe(false);
  expect(h.atlas.patch([changed], new Set(), new Set(), 1, 2)).toBe(false);
  expect(h.atlas.patch([h.request("new")], new Set(), new Set(), 1, 1)).toBe(false);
  expect(h.atlas.patch([], new Set(["0"]), new Set(), 1, 1)).toBe(false);
  expect(() => h.atlas.patch([{ ...changed, w: NaN }], new Set(), new Set(), 1, 1)).toThrow(RangeError);
  h.atlas.dispose();
});

it("U13 pending decode rejects sparse atlas replacement; full sync keeps generation guards", async () => {
  const h = harness(), wait = deferred<ImageBitmap | null>();
  h.decode.mockReturnValueOnce(wait.promise);
  const a = { ...h.request("a"), sources: ["synthetic"] }; h.sync([a]); h.atlas.tick();
  expect(h.atlas.patch([{ ...a, key: "later" }], new Set(["a"]), new Set(["a"]), 1, 1)).toBe(false);
  const latest = { ...a, key: "latest", sources: [] };
  h.sync([latest]); h.atlas.tick();
  const stale = bitmap(); wait.resolve(stale); await flush();
  expect(stale.close).toHaveBeenCalled(); expect(h.atlas.isReady(latest)).toBe(true);
});

it("U13 hidden card patches preserve flags and restore current geometry, matching full assembly", () => {
  const h = fakeGl(), renderer = createGpuRenderer(h.canvas)!, original = scene();
  original.lines = []; original.cards[0].selectionSlots = 4;
  renderer.setScene(original, true);
  renderer.setHidden(new Set(["a"])); renderer.setResultExport(new Set(["a"])); renderer.setErasing(new Set(["a"]));
  const card = { ...original.cards[0], w: 90, h: 55, dim: true };
  const rect = { owner: "a", x: -4, y: -4, w: 98, h: 63, radius: 5, borderWidth: 2,
    fill: [0, 0, 0, 0] as const, border: [1, 0, 0, 1] as const, under: true, dim: true };
  const next = { ...original, cards: [card], rects: [rect] };
  h.call("bufferData").mockClear(); h.call("bufferSubData").mockClear();
  renderer.setScene(next, true, { base: original.cards, cards: [card], rects: [rect], quads: [] });
  expect(h.call("bufferData")).not.toHaveBeenCalled();
  const hidden = [...h.call("bufferSubData").mock.calls[0][2]];
  expect(hidden[2]).toBe(0); expect(hidden[3]).toBe(0); expect(hidden[18]).toBe(0); expect(hidden[19]).toBe(0);
  h.call("bufferSubData").mockClear(); renderer.setHidden(null);
  const restored = hidden.slice();
  for (const call of h.call("bufferSubData").mock.calls) restored.splice(call[1] / 4, call[2].length, ...call[2]);
  expect(restored[2]).toBe(98); expect(restored[18]).toBe(90); expect(restored[22]).toBe(14);
  const f = fakeGl(), full = createGpuRenderer(f.canvas)!; full.setScene(next, true);
  const expected = [...f.call("bufferData").mock.calls.find(call => call[1]?.length === 64)![1]];
  for (let i = 6; i < restored.length; i += 16) restored[i] &= ~12;
  expect(restored).toEqual(expected);
  h.call("bufferSubData").mockClear(); renderer.setResultExport(null); renderer.setErasing(null);
  expect(h.call("bufferSubData")).toHaveBeenCalled();
  // A fragment count beyond reserved capacity must take the existing full path.
  const tooMany = { ...next, rects: Array.from({ length: 5 }, () => rect) };
  renderer.setScene(tooMany, true, { base: next.cards, cards: [card], rects: tooMany.rects, quads: [] });
  expect(h.call("bufferData")).toHaveBeenCalled();
  renderer.destroy(); full.destroy();
});


it("graph streaming line endpoints match full meshes including zero segments and dashed curves", () => {
  const h = fakeGl(), renderer = createGpuRenderer(h.canvas, { streamLines: true })!, s = scene();
  s.lines = Array.from({ length: 120 }, (_, i) => ({ ...s.lines[0], id: String(i), width: 1 + i % 3,
    gap: 2 + i % 5, points: new Float32Array([i, 0, i, 0, i + 20, 10]) }));
  renderer.setScene(s); void h.gl.bufferSubData;
  for (const delta of [10, 25, 0]) {
    const lines = s.lines.map((l, i) => ({ ...l, points: new Float32Array([i, delta, i + delta, 0, i + 20, 10 - delta]) }));
    h.call("bufferSubData").mockClear(); h.call("bufferData").mockClear();
    expect(renderer.setLinePoints!(new Map(lines.map(l => [l.id, l.points])))).toBe(true);
    expect(h.call("bufferData")).not.toHaveBeenCalled(); expect(h.call("bufferSubData")).toHaveBeenCalledTimes(1);
    const actual = [...h.call("bufferSubData").mock.calls[0][2]];
    const full = fakeGl(), reference = createGpuRenderer(full.canvas, { streamLines: true })!;
    reference.setScene({ ...s, lines });
    const expected = full.call("bufferData").mock.calls.find(call => call[1]?.length === 120 * 2 * 78)![1];
    expect(actual).toEqual([...expected]); reference.destroy();
  }
  h.call("bufferSubData").mockClear();
  expect(renderer.setLinePoints!(new Map([["unknown", new Float32Array(4)]]))).toBe(false);
  expect(renderer.setLinePoints!(new Map([["0", new Float32Array(4)]]))).toBe(false);
  expect(h.call("bufferSubData")).not.toHaveBeenCalled();
  renderer.destroy(); expect(renderer.setLinePoints!(new Map())).toBe(false);
  const regular = fakeGl(), legacy = createGpuRenderer(regular.canvas)!;
  legacy.setScene(s); expect(legacy.setLinePoints!(new Map())).toBe(false); legacy.destroy();
});

it.each(["hidden", "hover", "preview", "context"])("bulk card positions match sparse writes and preserve %s", state => {
  const s = scene(); s.lines = [];
  s.cards = Array.from({ length: 80 }, (_, i) => ({ ...s.cards[0], id: String(i), x: i * 50, z: i, previewBorder: { on: [1, 0, 1, 1], off: [1, 0, 0, 1] } }));
  s.rects = s.cards.map(c => ({ ...c, owner: c.id, under: true, y: c.y + 6, fill: [0, 0, 0, .4], border: [0, 0, 0, 0], borderWidth: 0, soft: 18 }));
  const run = (bulk: boolean) => {
    const h = fakeGl(), renderer = createGpuRenderer(h.canvas)!; renderer.setScene(s); void h.gl.bufferSubData;
    const memory = new Float32Array(h.call("bufferData").mock.calls.find(c => c[1]?.length === 80 * 2 * 16)![1]);
    h.call("bufferSubData").mockClear();
    renderer.setHidden(new Set(["5", "45"])); renderer.setResultExport(new Set(["6"]));
    if (state === "hover") renderer.setHovered("7", [0, 1, 1, 1]);
    if (state === "preview") renderer.setSelectionPreview(new Set(["8"]), null, s.cards.map(c => c.id));
    if (state === "context") h.canvas.dispatchEvent(new Event("webglcontextlost", { cancelable: true }));
    // Apply transient GPU-only writes to the reference memory first.
    for (const c of h.call("bufferSubData").mock.calls) memory.set(c[2], c[1] / 4);
    h.call("bufferSubData").mockClear();
    const changed = renderer.setPositions(new Map(s.cards.map(c => [c.id, { x: c.x + 100, y: c.y - 50 }])), bulk);
    const uploads = h.call("bufferSubData").mock.calls.length;
    for (const c of h.call("bufferSubData").mock.calls) memory.set(c[2], c[1] / 4);
    renderer.destroy(); return { memory, changed, uploads };
  };
  const sparse = run(false), bulk = run(true);
  expect(bulk.memory).toEqual(sparse.memory); expect(bulk.changed).toBe(sparse.changed);
  expect(bulk.uploads).toBe(state === "hidden" ? 1 : sparse.uploads);
});

it("대기 중에는 굽기를 쉬고 취소된 디코드의 자리 반환과 실패도 알린다", async () => {
  const h = harness({ decodes: 1 }), old = deferred<ImageBitmap | null>();
  h.decode.mockReturnValueOnce(old.promise).mockRejectedValueOnce(new Error("offline"));
  h.sync([{ ...h.request("a"), sources: ["a"] }]);
  expect(h.atlas.tick()).toMatchObject({ pending: 1, waitingForDecode: true });
  const b = { ...h.request("b"), sources: ["b"] };
  h.sync([b]);
  expect(h.atlas.tick().waitingForDecode).toBe(true);
  old.resolve(null); await flush();
  expect(h.onDecodeReady).toHaveBeenCalledTimes(1);
  expect(h.atlas.tick().waitingForDecode).toBe(true);
  await flush();
  expect(h.onDecodeReady).toHaveBeenCalledTimes(2);
  expect(h.atlas.tick().pending).toBe(0);
  expect(h.atlas.isReady(b)).toBe(true);
});
