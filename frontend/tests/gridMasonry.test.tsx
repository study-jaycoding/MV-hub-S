// @vitest-environment jsdom
// 워크스페이스 그리드 Layout: Square · Masonry(Jay 2026-10-30 — "이 전체 보기에서 마우스 우클릭을 하면 지금처럼 스퀘어로 카드가 보이던지
//  이미지2처럼 보이던지 정하는게 나오면 좋겠다" → 모의 그림 → "이대로 만들어"). 기록: docs/status/그리드_Masonry_2026-10-30.md
//  · 줄 계산(lib/gridVirtualRows) — 폭을 넘기는 순간 줄을 끊고 꽉 차게 높이를 줄인다 · 끝난 줄은 목표 높이 · 위아래 = 가로로 가장 가까운 카드
//  · 자리마다 기억(placeViews) · 격자(ThumbnailGrid)가 칸을 비율대로 그리고 잰 비율로 다시 짠다
//  · Layout 을 고르는 곳 = 툴바 보기 단추 창(tests/toolbarPopovers.test.tsx — 처음의 '전체 보기 단추 우클릭 메뉴'를 같은 날 대신했다)
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ThumbnailGrid } from "../src/components/ThumbnailGrid";
import { buildGridRows, MASONRY_MAX_STRETCH, MASONRY_MIN_ROW_HEIGHT, masonryCellCropped, masonryCellRatio, masonryNeedsContain, navigateGrid, paramAspectRatio, type JustifyOptions } from "../src/lib/gridVirtualRows";
import { parsePlaceViews, withPlaceView } from "../src/lib/placeViews";
import type { Generation } from "../src/types";

vi.mock("virtua", async () => {
  const { forwardRef, useImperativeHandle } = await import("react");
  return { Virtualizer: forwardRef((props: { data: unknown[]; children: (row: unknown) => React.ReactNode }, ref) => {
    useImperativeHandle(ref, () => ({ scrollToIndex: () => {} }));
    return <>{props.data.map(props.children)}</>;
  }) };
});
vi.mock("../src/api", () => ({ api: { thumbOrRaw: (path: string) => path, mediaUrl: (path: string) => path } }));
vi.mock("../src/lib/useGenerationViewsSynced", () => ({ useGenerationViewsSynced: () => ({ card: {}, asset: {} }) }));
vi.mock("../src/lib/modelCatalog", () => ({ useModelDisplayName: () => (name: string) => name }));
vi.mock("../src/lib/i18n", () => ({ t: (value: string) => value, useT: () => (value: string) => value }));
vi.mock("../src/components/MediaThumbnail", () => ({ MediaThumbnail: () => <span>thumbnail</span> }));

const gen = (id: string, aspect?: string, day = "2026-10-01"): Generation => ({
  id, model: "test", prompt: "test", status: "done", created_at: `${day}T12:00:00Z`,
  assets: [{ id: `asset-${id}`, type: "image", file_path: `/test/${id}.png` }],
  tags: [], auto_tags: [], references: [], shared: false, is_mine: true, params: aspect ? { aspect_ratio: aspect } : {},
}) as unknown as Generation;
const ratioById: Record<string, number> = {};
const justify = (width: number, targetHeight: number, gap: number): JustifyOptions => ({ width, targetHeight, gap, ratioOf: (g) => ratioById[g.id] ?? 1 });
const dayOf = (iso: string) => ({ key: iso.slice(0, 10), label: iso.slice(0, 10) });

describe("Masonry 줄 계산(lib/gridVirtualRows)", () => {
  it("비율 읽기 — 16:9 · 9x16 · 소수. auto·없음·0 은 null", () => {
    expect(paramAspectRatio({ aspect_ratio: "16:9" })).toBeCloseTo(16 / 9);
    expect(paramAspectRatio({ aspect_ratio: "9x16" })).toBeCloseTo(9 / 16);
    expect(paramAspectRatio({ aspect_ratio: "2.39:1" })).toBeCloseTo(2.39);
    for (const params of [{ aspect_ratio: "auto" }, {}, null, { aspect_ratio: "0:1" }, { aspect_ratio: 1.5 }]) expect(paramAspectRatio(params)).toBeNull();
  });

  it("칸 비율은 9:16 ~ 4 — 더 좁은 그림만 전체 보기(Jay 12-10 안 B · 생성·어셋 격자가 같이 쓴다)", () => {
    expect([masonryCellRatio(0.25), masonryCellRatio(4 / 9), masonryCellRatio(9 / 16), masonryCellRatio(1), masonryCellRatio(5)]).toEqual([9 / 16, 9 / 16, 9 / 16, 1, 4]);
    expect([masonryNeedsContain(0.25), masonryNeedsContain(4 / 9), masonryNeedsContain(9 / 16), masonryNeedsContain(1)]).toEqual([true, true, false, false]);
  });

  it("넓은 그림이 줄을 105px 아래로 낮추면 다음 줄로 — 남은 줄은 늘리되 목표의 4/3 까지, 넘으면 목표 높이(Codex 12-10)", () => {
    // Codex 반례: 800px · 배율 0.7(119px) · 16:9 셋 + 9:16 + 4:1 — 예전엔 한 줄 79px 로 낮아져 9:16 칸(45×79)에 단추가 안 들어갔다
    // 가장 낮은 줄의 색 막대 카드 썸네일 = 칸 - 테두리 2 - 색 막대 14 → 9:16 은 57×89 — cardGripAlign 이 이 썸네일을 잰다
    expect([Math.floor(MASONRY_MIN_ROW_HEIGHT * 9 / 16 - 2), MASONRY_MIN_ROW_HEIGHT - 16]).toEqual([57, 89]);
    Object.assign(ratioById, { w1: 16 / 9, w2: 16 / 9, w3: 16 / 9, n: 9 / 16, x: 4, n2: 9 / 16, x2: 4 });
    const rows = buildGridRows(["w1", "w2", "w3", "n", "x"].map((id) => gen(id)), 3, false, undefined, justify(800, 119, 4)).rows.filter((row) => row.type === "cards");
    expect(rows.map((row) => row.items.map((g) => g.id))).toEqual([["w1", "w2", "w3", "n"], ["x"]]);
    expect(rows[0].height).toBeCloseTo((800 - 3 * 4) / (3 * 16 / 9 + 9 / 16)); // 133.6 — 폭에 맞춰 늘림(158.7 이하)
    expect(rows[1].height).toBe(119);
    // 남은 줄을 4/3 넘게 늘려야 하면 목표 높이 그대로 · 4:1 혼자 줄 폭을 넘으면 — 400 ÷ 4 = 100 이 아니라 105px, 칸은 줄 폭 400 까지(그 칸은 전체 보기)
    const short = buildGridRows([gen("n2"), gen("x2")], 3, false, undefined, justify(400, 119, 4)).rows.filter((row) => row.type === "cards");
    expect(short.map((row) => [row.items.map((g) => g.id), row.height, row.widths])).toEqual([[["n2"], 119, [119 * 9 / 16]], [["x2"], 105, [400]]]);
    expect([masonryCellCropped(400, 105, 4), masonryCellCropped(119 * 9 / 16, 119, 9 / 16), masonryCellCropped(800, 200, 4)]).toEqual([true, false, false]);
    // 목표가 105 이하(시험의 작은 목표)면 예전대로 폭에 맞춘다
    expect(buildGridRows([gen("x2")], 3, false, undefined, justify(300, 100, 4)).rows[0]).toMatchObject({ height: 75, widths: [300] });
    // Codex 재확인 반례: 1:4 둘 + 16:9 둘 + 4:1 — 89px 하한에선 한 줄 90px(색 막대 카드 썸네일 49×74)로 통과했다
    Object.assign(ratioById, { m1: 9 / 16, m2: 9 / 16, m3: 16 / 9, m4: 16 / 9, m5: 4 });
    const re = buildGridRows(["m1", "m2", "m3", "m4", "m5"].map((id) => gen(id)), 3, false, undefined, justify(800, 119, 4)).rows.filter((row) => row.type === "cards");
    expect(re.map((row) => [row.items.map((g) => g.id), row.height])).toEqual([[["m1", "m2", "m3", "m4"], 119], [["m5"], 119]]); // 늘리면 168px(4/3 넘음) → 목표 높이
    // 여러 폭·배율·비율을 섞어도 — 모든 줄이 105px 이상(한 장 줄 포함), 여러 장 줄은 목표의 4/3 이하, 칸은 줄 폭을 넘지 않는다
    const pool = [9 / 16, 1, 4 / 3, 16 / 9, 2, 21 / 9, 4];
    let seed = 7;
    const list = Array.from({ length: 300 }, (_, i) => { seed = (seed * 1103515245 + 12345) % 2147483648; ratioById[`r${i}`] = pool[seed % pool.length]; return gen(`r${i}`); });
    for (const width of [400, 800, 1000, 1500]) for (const target of [119, 170, 289]) {
      for (const row of buildGridRows(list, 3, false, undefined, justify(width, target, 4)).rows) {
        if (row.type !== "cards") continue;
        const used = row.widths!.reduce((sum, w) => sum + w, 0) + 4 * (row.widths!.length - 1);
        expect([row.height! >= MASONRY_MIN_ROW_HEIGHT - 1e-9, row.items.length === 1 || row.height! <= target * MASONRY_MAX_STRETCH + 1e-9, used <= width + 1e-6]).toEqual([true, true, true]);
      }
    }
  });

  it("폭을 넘기는 순간 줄을 끊고 줄 폭이 꽉 차게 높이를 줄인다(목표 이하) · 끝난 줄은 목표 높이 · 격자 위치는 Square 와 같은 규칙", () => {
    const list = ["a", "b", "c", "d", "e", "f"].map((id) => gen(id));
    Object.assign(ratioById, { a: 16 / 9, b: 1, c: 9 / 16, d: 16 / 9, e: 4 / 3, f: 1 });
    const model = buildGridRows(list, 3, false, undefined, justify(1000, 170, 4));
    const cards = model.rows.filter((row) => row.type === "cards");
    expect(cards.map((row) => row.items.map((g) => g.id))).toEqual([["a", "b", "c", "d", "e"], ["f"]]);
    const [full, last] = cards;
    const ratioSum = 16 / 9 + 1 + 9 / 16 + 16 / 9 + 4 / 3;
    expect(full.height).toBeCloseTo((1000 - 4 * 4) / ratioSum);
    expect(full.height!).toBeLessThan(170);
    expect(full.widths!.reduce((sum, width) => sum + width, 0) + 4 * 4).toBeCloseTo(1000); // 꽉 찬다
    expect([last.height, last.widths]).toEqual([170, [170]]); // 늘리지 않는다
    list.forEach((_, index) => {
      const pos = model.posByGen[index];
      expect(model.navGrid[pos.navRow][pos.col]).toBe(index);
    });
    expect(model.rowIndexOfNavRow).toEqual([0, 1]);
    // Square(justify 없음)는 그대로 — 높이·폭·가운데 자리가 없다
    const square = buildGridRows(list, 3, false);
    expect(square.rows.map((row) => row.type === "cards" && [row.items.length, row.height, row.widths])).toEqual([[3, undefined, undefined], [3, undefined, undefined]]);
    expect(square.navCenters).toBeUndefined();
  });

  it("날짜가 바뀌면 그 줄은 목표 높이로 끝나고 머리 줄이 들어간다 · 날짜 묶음은 그대로", () => {
    const list = [gen("a", undefined, "2026-10-02"), gen("b", undefined, "2026-10-02"), gen("c", undefined, "2026-10-01")];
    Object.assign(ratioById, { a: 1, b: 1, c: 1 });
    const model = buildGridRows(list, 3, true, dayOf, justify(1000, 100, 4));
    expect(model.rows.map((row) => row.type === "header" ? row.dayKey : [row.items.map((g) => g.id), row.height]))
      .toEqual(["2026-10-02", [["a", "b"], 100], "2026-10-01", [["c"], 100]]);
    expect([...model.dateGroups!.entries()].map(([day, group]) => [day, group.ids])).toEqual([["2026-10-02", ["a", "b"]], ["2026-10-01", ["c"]]]);
  });

  it("위·아래는 열 번호가 아니라 가로로 가장 가까운 카드로 간다(줄마다 칸이 다르다)", () => {
    // 1줄 = 넓은 A(8) · B(3) → 높이 1000/11 · 가운데 363.6 · 863.6 / 2줄 = 정사각 열 장(가운데 50, 150, …, 950)
    const ids = ["A", "B", "C", "D", "E", "F", "G", "H", "I", "J", "K", "L"];
    const list = ids.map((id) => gen(id));
    Object.assign(ratioById, Object.fromEntries(ids.map((id) => [id, id === "A" ? 8 : id === "B" ? 3 : 1])));
    const model = buildGridRows(list, 3, false, undefined, justify(1000, 100, 0));
    expect(model.navGrid.map((row) => row.length)).toEqual([2, 10]);
    const to = (from: string, key: string) => ids[navigateGrid(model, ids.indexOf(from), key) ?? -1];
    expect(to("B", "ArrowDown")).toBe("K"); // 가운데 863.6 → 850(K) · 열 번호(1)로 가면 D 였다
    expect(to("A", "ArrowDown")).toBe("F");
    expect(to("L", "ArrowUp")).toBe("B");
    expect(to("C", "ArrowUp")).toBe("A");
    expect([to("A", "ArrowRight"), to("B", "ArrowLeft"), to("C", "ArrowDown")]).toEqual(["B", "A", undefined]);
  });
});

describe("자리마다 기억(placeViews)", () => {
  it("masonry 는 참·거짓만 읽고 다른 설정과 함께 적힌다", () => {
    expect(parsePlaceViews({ a: { layout: "grid", masonry: true }, b: { layout: "grid", masonry: "yes" } }))
      .toEqual({ a: { layout: "grid", group: false, masonry: true }, b: { layout: "grid", group: false } });
    const views = withPlaceView({ a: { layout: "grid", group: false, fill: false } }, "a", { layout: "grid", group: false, masonry: true });
    expect(views.a).toEqual({ layout: "grid", group: false, fill: false, masonry: true });
  });
});

let host: HTMLDivElement;
let root: Root;
let frames: Map<number, FrameRequestCallback>;
let frameId: number;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  frames = new Map(); frameId = 0;
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => { frames.set(++frameId, callback); return frameId; });
  vi.stubGlobal("cancelAnimationFrame", (id: number) => frames.delete(id));
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  HTMLElement.prototype.scrollTo = vi.fn();
  host = document.createElement("div"); document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals(); vi.restoreAllMocks();
});
const flushFrames = () => act(() => { const pending = [...frames.values()]; frames.clear(); pending.forEach((callback) => callback(0)); });

describe("격자(ThumbnailGrid) — Masonry 칸", () => {
  const noop = () => {};
  // 폭 400 · 목표 170 · 간격 4 — g1(16:9)+g2(1:1) 이 한 줄, g3(9:16)+g4(설정 비율 없음 → 1)+g5(21:9) 가 한 줄
  const list = [gen("g1", "16:9"), gen("g2", "1:1"), gen("g3", "9:16"), gen("g4"), gen("g5", "21:9")];
  const draw = (masonry: boolean) => act(() => root.render(
    <ThumbnailGrid generations={list} tab="my" scale={1} fill layout="grid" masonry={masonry} groupByDate={false}
      selectedIds={new Set()} onSelectedChange={noop} onToggleSelect={noop} onSetSource={noop} onSetTags={noop} onOpenComments={noop}
      onRegenerate={noop} onPublish={noop} onUnpublish={noop} onFinalize={noop} onUnfinalize={noop} onImport={noop} onRestore={noop}
      dimDeleted={false} onInfo={noop} onPreview={noop} />,
  ));
  const rowsShown = () => [...host.querySelectorAll<HTMLElement>(".gen-vrow-masonry")].map((row) =>
    [...row.querySelectorAll<HTMLElement>(".gen-cell")].map((cell) => [cell.dataset.id, Math.round(parseFloat(cell.style.width)), Math.round(parseFloat(cell.style.height))]));

  it("칸 = 줄 높이 × 그림 비율 · 썸네일이 뜨면 잰 비율로 다시 짠다 · Square 는 지금 그대로", () => {
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(400);
    draw(false);
    expect([host.querySelectorAll(".gen-vrow-grid").length, host.querySelector(".gen-vrow-masonry")]).toEqual([3, null]); // (400 + 12) / (180 + 12) = 2열 → 다섯 장은 세 줄
    draw(true);
    const h1 = 396 / (16 / 9 + 1);
    expect(rowsShown()).toEqual([
      [["g1", Math.round(h1 * 16 / 9), Math.round(h1)], ["g2", Math.round(h1), Math.round(h1)]],
      // g5(21:9)까지 넣으면 101px — 105px 아래라 다음 줄로, g3·g4 줄을 늘리면 4/3 를 넘어 목표 높이(Codex 12-10)
      [["g3", Math.round(170 * 9 / 16), 170], ["g4", 170, 170]],
      [["g5", Math.round(170 * 21 / 9), 170]],
    ]);
    // 카드 썸네일(.card-thumb 바로 밑)이 w×h 로 떴다 — load 는 올라오지 않는다(격자가 잡기 단계로 듣는다)
    const loadThumb = (id: string, w: number, h: number, into = ".card-thumb") => {
      const img = document.createElement("img");
      Object.defineProperties(img, { naturalWidth: { value: w }, naturalHeight: { value: h } });
      host.querySelector(`.gen-cell[data-id="${id}"] ${into}`)!.appendChild(img);
      act(() => { img.dispatchEvent(new Event("load")); });
    };
    loadThumb("g4", 400, 200); // 설정 없음 → 2:1
    flushFrames();
    const h3 = 396 / (9 / 16 + 2);
    expect(rowsShown()).toEqual([
      [["g1", Math.round(h1 * 16 / 9), Math.round(h1)], ["g2", Math.round(h1), Math.round(h1)]],
      [["g3", Math.round(h3 * 9 / 16), Math.round(h3)], ["g4", Math.round(h3 * 2), Math.round(h3)]],
      [["g5", Math.round(170 * 21 / 9), 170]], // 끝난 줄 — 목표 높이
    ]);
    // 설정 비율과 같게 뜬 카드는 다시 짜지 않는다 · 생성 중 로고(.thumb-placeholder 안)는 카드 모양이 아니라 재지 않는다
    loadThumb("g2", 300, 300);
    const placeholder = document.createElement("div");
    placeholder.className = "thumb-placeholder";
    host.querySelector('.gen-cell[data-id="g5"] .card-thumb')!.appendChild(placeholder);
    loadThumb("g5", 100, 300, ".card-thumb .thumb-placeholder");
    expect(frames.size).toBe(0);
    // 설정 비율이 있어도 실제 그림이 다르면(설정 16:9 → 실제 9:16) 실제 비율로 다시 짠다 — 설정대로면 가운데만 잘려 보였다(Jay 2026-12-09)
    loadThumb("g1", 900, 1600);
    expect(frames.size).toBe(1);
    flushFrames();
    // 좁아진 g1 덕에 g3 까지 한 줄 — g4 까지 넣으면 94px(105px 아래)라 g4 는 다음 줄, 이 줄은 폭에 맞춰 늘린다(Codex 12-10)
    const h4 = 392 / (9 / 16 + 1 + 9 / 16);
    expect(rowsShown()[0]).toEqual([
      ["g1", Math.round(h4 * 9 / 16), Math.round(h4)], ["g2", Math.round(h4), Math.round(h4)], ["g3", Math.round(h4 * 9 / 16), Math.round(h4)],
    ]);
  });

  it("9:16 보다 좁은 그림 — 칸은 9:16 폭 그대로, 그 카드만 전체 보기(contain) · 9:16 으로 다시 뜨면 꽉(Jay 12-10 안 B)", () => {
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(400);
    // 잰 비율은 모듈에 남는다 — 앞 시험과 겹치지 않는 id
    const narrow = [gen("n1", "1:4"), gen("n2", "9:16"), gen("n3", "1:1")];
    act(() => root.render(
      <ThumbnailGrid generations={narrow} tab="my" scale={1} fill layout="grid" masonry groupByDate={false}
        selectedIds={new Set()} onSelectedChange={noop} onToggleSelect={noop} onSetSource={noop} onSetTags={noop} onOpenComments={noop}
        onRegenerate={noop} onPublish={noop} onUnpublish={noop} onFinalize={noop} onUnfinalize={noop} onImport={noop} onRestore={noop}
        dimDeleted={false} onInfo={noop} onPreview={noop} />,
    ));
    const w916 = Math.round(170 * 9 / 16); // 끝난 줄 — 목표 높이 170
    const shown = () => [rowsShown(), ["n1", "n2", "n3"].map((id) => !!host.querySelector(`.gen-cell[data-id="${id}"] .card.card-grid.contain`))];
    expect(shown()).toEqual([[[["n1", w916, 170], ["n2", w916, 170], ["n3", 170, 170]]], [true, false, false]]); // 설정 1:4 → 칸은 9:16
    const load = (id: string, w: number, h: number) => {
      const img = document.createElement("img");
      Object.defineProperties(img, { naturalWidth: { value: w }, naturalHeight: { value: h } });
      host.querySelector(`.gen-cell[data-id="${id}"] .card-thumb`)!.appendChild(img);
      act(() => { img.dispatchEvent(new Event("load")); });
    };
    load("n2", 100, 400); // 설정 9:16 이 실제로는 1:4 — 칸 모양은 같아도 전체 보기로 바꿔 다시 그린다
    expect(frames.size).toBe(1);
    flushFrames();
    load("n1", 900, 1600); // 설정 1:4 가 실제로는 9:16 — 꽉으로 돌아간다
    flushFrames();
    expect(shown()).toEqual([[[["n1", w916, 170], ["n2", w916, 170], ["n3", 170, 170]]], [false, true, false]]);
  });

  it("넓은 그림 한 장이 혼자 줄 폭을 넘는 좁은 격자 — 줄은 105px, 칸은 줄 폭까지, 그 카드만 전체 보기(Codex 12-10)", () => {
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(300); // 4:1 은 300 ÷ 4 = 75px 로 낮아졌다
    act(() => root.render(
      <ThumbnailGrid generations={[gen("p1", "4:1"), gen("p2", "1:1")]} tab="my" scale={1} fill layout="grid" masonry groupByDate={false}
        selectedIds={new Set()} onSelectedChange={noop} onToggleSelect={noop} onSetSource={noop} onSetTags={noop} onOpenComments={noop}
        onRegenerate={noop} onPublish={noop} onUnpublish={noop} onFinalize={noop} onUnfinalize={noop} onImport={noop} onRestore={noop}
        dimDeleted={false} onInfo={noop} onPreview={noop} />,
    ));
    const contain = ["p1", "p2"].map((id) => !!host.querySelector(`.gen-cell[data-id="${id}"] .card.card-grid.contain`));
    expect([rowsShown(), contain]).toEqual([[[["p1", 300, 105]], [["p2", 170, 170]]], [true, false]]);
  });
});
