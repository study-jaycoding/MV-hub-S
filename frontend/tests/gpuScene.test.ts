import { v3Fixture } from "./comfyDynamicFixture";
import { comfyInputPorts, comfyPortDelta } from "../src/lib/sceneEdges";
// GPU 판 그릴 모델(features/canvas/gpu/gpuScene) — 모습 열쇠·지원 판정·선 모양·단순화(docs/status/캔버스_GPU판설계_2026-11-11.md 계약 draw·geometry).
import { describe, expect, it, vi } from "vitest";
import { buildGpuConnections, buildGpuScene, patchGpuSceneCards, gpuScenePatch, patchGpuSceneSelection, edgeStyle, flattenPath, stableKey, type GpuSceneInput } from "../src/features/canvas/gpu/gpuScene";
import { BOARD_KINDS, boardItemSources, buildBoardItem, drawBoardItem, type BoardBuildContext } from "../src/lib/boardCanvasDraw";
import { edgePathMerged } from "../src/lib/sceneEdges";
import type { SceneCard } from "../src/lib/scenes";
import { refreshHitIndex } from "../src/features/canvas/gpu/gpuHit";

const build: BoardBuildContext = {
  workspaceId: "ws", fill: true, cardsById: new Map(), resolvedEdges: [], genData: {},
  filters: { typeFilter: "all", colorFilter: new Set(), tagFilter: new Set(), sharedOnly: false, commentOnly: false, finalOnly: false } as never,
  folderSel: null, modelBlocked: () => false, waiting: () => false, genMissing: () => false, genKnown: () => true, disabled: () => false,
  hideFailed: false, lastViewedCardId: null, logo: "/logo.svg", refStatus: () => undefined, refHeldTitle: () => undefined,
};
const text = (id: string, x: number, body = "hello") => ({ id, kind: "text", x, y: 0, text: body }) as unknown as SceneCard;
const boardDraw = { kinds: BOARD_KINDS, build: buildBoardItem, sources: boardItemSources, draw: drawBoardItem };
const input = (over: Partial<GpuSceneInput> = {}): GpuSceneInput => ({
  cards: [{ card: text("t", 0), w: 260, h: 120 }], boardDraw, build, selected: new Set(), glow: new Set(), offServer: new Set(), listKind: () => null,
  lines: [], dots: [], groups: [], variantCount: () => 0, folderChip: () => undefined, refTypeLabel: () => "Image", ...over, // variantCount = 배지에 띄울 수(0 = 없음, scenes.variantBadgeCount)
});

it("U23b different selection sets carry only changed fragments plus the new order", () => {
  const cards = Array.from({ length: 2000 }, (_, i) => ({ card: text(`s${i}`, i * 300), w: 260, h: 120 }));
  let options = input({ cards, reserveSelection: true, linkedPorts: () => "" });
  let model = buildGpuScene(options);
  for (const selected of [new Set(cards.slice(0, 14).map(c => c.card.id)), new Set(cards.slice(14, 28).map(c => c.card.id)), new Set<string>()]) {
    const order = [...cards].sort((a, b) => Number(selected.has(a.card.id)) - Number(selected.has(b.card.id))).map(c => c.card.id);
    const next = patchGpuSceneSelection(model, options, selected, order), delta = gpuScenePatch(next)!;
    expect(delta).toBeDefined(); expect(delta.base).toBe(model.cards);
    const changed = cards.filter(c => selected.has(c.card.id) !== options.selected.has(c.card.id)).map(c => c.card.id).sort();
    expect(delta.cards.map(c => c.id).sort()).toEqual(changed);
    expect(delta.order).toBe(next.cards);
    expect(delta.rects.every(r => changed.includes(r.owner!))).toBe(true);
    expect(delta.quads.every(q => changed.includes(q.owner!))).toBe(true);
    const requestIds = new Set([...changed, ...delta.quads.map(q => q.id)]);
    expect(delta.requests).toEqual(next.requests.filter(r => requestIds.has(r.id)));
    for (const id of selected) expect(next.requests.some(r => r.id === `label:${id}`)).toBe(true);
    expect(patchGpuSceneSelection(next, { ...options, selected }, selected, order)).toBe(next);
    options = { ...options, selected }; model = next;
  }
});

it.each([false, true])("U6 selection patch matches a full build, including ports, labels and spotlight (%s)", spotlight => {
  const cards = ["text", "generation", "reference", "list", "comfy", "render", "view", "head"].map((kind, i) => ({
    card: { ...text(`c${i}`, i * 300), kind, comfyCfg: kind === "comfy" ? { content: "{}", status: "idle" } : undefined } as SceneCard, w: 260, h: 180,
  }));
  const make = vi.fn(boardDraw.build);
  let opts = input({ cards, boardDraw: { ...boardDraw, build: make }, linkedPorts: () => "in in-ref out",
    spot: spotlight ? { color: "#ff0000", hit: new Set(["c1"]) } : null });
  let model = buildGpuScene(opts);
  let hit = refreshHitIndex(null, model.cards);
  for (const selected of [new Set(["c1", "c0", "c4", "c5"]), new Set(["c2", "c3", "c6"]), new Set<string>()]) {
    const rank = (id: string) => opts.spot?.hit.has(id) ? 3 : selected.has(id) ? 2 : 0;
    const ordered = [...cards].sort((a, b) => rank(a.card.id) - rank(b.card.id));
    make.mockClear();
    const patch = patchGpuSceneSelection(model, opts, selected, ordered.map(({ card }) => card.id));
    expect(make.mock.calls.map(([card]) => card.id).sort()).toEqual(cards.filter(({ card }) => selected.has(card.id) !== opts.selected.has(card.id)).map(({ card }) => card.id).sort());
    const full = buildGpuScene({ ...opts, cards: ordered, selected });
    const normalize = (value: typeof model) => ({ ...value,
      requests: value.requests.map(({ draw: _draw, ...request }) => request).sort((a, b) => a.id.localeCompare(b.id)),
      rects: [...value.rects].sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))),
      quads: [...value.quads].sort((a, b) => a.id.localeCompare(b.id)),
    });
    expect(normalize(patch)).toEqual(normalize(full));
    // U23: 선택 추가·교체·해제의 경량 색인도 전체 재구성과 같은 판정 자료를 갖는다.
    hit = refreshHitIndex(hit, patch.cards);
    expect(hit.boxes).toEqual(refreshHitIndex(null, full.cards).boxes);
    const unchanged = model.requests.find(request => request.id === "c7")!;
    expect(patch.requests.find(request => request.id === "c7")).toBe(unchanged);
    model = patch; opts = { ...opts, selected };
  }
});

it("U6 connection geometry reuses untouched lines/dots and invalidates role changes", () => {
  const source = { lines: [{ d: "M 0 0 L 100 100", cls: "scene-edge" }, { d: "M 20 20 L 100 100", cls: "scene-edge text" }], dots: [{ x: 0, y: 0, cls: "idle" }] };
  const before = buildGpuConnections(source);
  const next = buildGpuConnections({ ...source, lines: [source.lines[0], { ...source.lines[1], d: "M 30 30 L 100 100" }] }, before);
  expect(next.lines[0]).toBe(before.lines[0]); expect(next.lines[1]).not.toBe(before.lines[1]); expect(next.dots[0]).toBe(before.dots[0]);
  const role = buildGpuConnections({ ...source, lines: [{ ...source.lines[0], cls: "scene-edge ref active" }, source.lines[1]] }, before);
  expect(role.lines[0]).not.toBe(before.lines[0]);
});

it("U2 2000장 중 내용 한 장 확정은 그 카드의 굽기 키만 바꾼다", () => {
  const cards = Array.from({ length: 2000 }, (_, i) => ({ card: text(`c${i}`, i * 300), w: 260, h: 120 }));
  const original = buildGpuScene(input({ cards }));
  const nextCards = cards.map((entry, i) => i === 999 ? { ...entry, card: { ...entry.card, text: "edited" } } : entry);
  const next = buildGpuScene(input({ cards: nextCards }));
  const keys = new Map(original.requests.map(request => [request.id, request.key]));
  expect(next.requests.filter(request => request.key !== keys.get(request.id)).map(request => request.id)).toEqual(["c999"]);
});

it.each(["head", "stroke", "transparent"])("테두리 없는 %s는 선택 미리보기에도 몸통 테두리가 없다", kind => {
  const card = { ...text("a", 0), kind: kind === "transparent" ? "text" : kind } as SceneCard;
  const opts = input({ cards: [{ card, w: 200, h: 120 }], boardDraw: { ...boardDraw, build: () => ({
    id: "a", kind: "registered", cardKind: card.kind, x: 0, y: 0, w: 200, h: 120, appearance: null, sources: [], paint() {},
    rules: kind === "stroke" ? { border: "none" } : kind === "transparent" ? { transparentBody: true } : {},
  }) as never } });
  const model = buildGpuScene(opts), selected = buildGpuScene({ ...opts, selected: new Set(["a"]) });
  expect(model.cards[0].previewBorder!.on).toEqual(selected.cards[0].border);
  expect(model.cards[0].previewBorder!.on[3]).toBe(0);
  expect(selected.cards[0].borderWidth).toBe(0);
});

it("그룹 이름표·잠금은 공통 DOM에 맡기고 GPU는 틀·접힌 막대만 그린다", () => {
  const group = { id: "g", x: 100, y: 200, w: 300, h: 200, name: "그룹", count: 2, color: null, collapsed: false, selected: false };
  const model = buildGpuScene(input({ groups: [{ ...group, locked: true }] }));
  expect(model.quads.find(quad => quad.id === "group:g")).toBeUndefined();
  expect(model.requests.find(quad => quad.id === "group:g")).toBeUndefined();
  expect(model.rects[0]).toMatchObject({ x: 100, y: 200, w: 300, h: 200 });
  const collapsed = buildGpuScene(input({ groups: [{ ...group, collapsed: true }] }));
  expect(collapsed.quads.some(quad => quad.id === "group-folded:g")).toBe(true);
});

it("접힌 막대 글자는 오른쪽 끝 정렬 — 왼쪽은 안쪽 이름표 자리(Jay 12-11)", () => {
  const group = { id: "g", x: 100, y: 200, w: 200, h: 26, name: "Group 1", count: 3, color: null, collapsed: true, selected: false };
  const folded = buildGpuScene(input({ groups: [group] })).requests.find(request => request.id === "group-folded:g")!;
  const calls: { align: string; x: number }[] = [];
  const g = { textAlign: "left", font: "", fillStyle: "", textBaseline: "",
    fillText(_text: string, x: number) { calls.push({ align: this.textAlign, x }); } };
  folded.draw(g as never, () => undefined as never);
  expect(calls).toEqual([{ align: "right", x: folded.w }]);
});

it("E: GPU New 이름표도 고를 때만 22px 로고를 굽고 글자는 그리지 않는다 — DOM 알약과 같은 30×26(묶음 리뷰 3 A3)", () => {
  const card: SceneCard = { id: "n", kind: "generation", x: 100, y: 100 };
  const cards = [{ card, w: 260, h: 200 }];
  expect(buildGpuScene(input({ cards })).requests.find(request => request.id === "label:n")).toBeUndefined();
  const model = buildGpuScene(input({ cards, selected: new Set(["n"]) }));
  const label = model.requests.find(request => request.id === "label:n")!;
  expect(label.sources).toEqual(["/logo.svg"]);
  const drawImage = (...args: unknown[]) => calls.push(args), calls: unknown[][] = [];
  const image = {} as CanvasImageSource;
  label.draw({ beginPath() {}, roundRect() {}, fill() {}, drawImage } as never, () => image);
  expect(calls).toEqual([[image, 4, 2, 22, 22]]);
  expect(label).toMatchObject({ w: 30, h: 26 });
  expect(model.quads.find(quad => quad.id === "label:n")).toMatchObject({ x: 100, y: 66, w: 30, h: 26 });
});

it.each([undefined, 1, 2])("set_connections_preserve_role_and_geometry v%s", version => {
  const c: SceneCard = { id: "c", kind: "comfy", x: 400, y: 50, w: 180, h: 150,
    comfyCfg: { inputBindingVersion: version, content: "{}", inputRoles: version === 2 ? {} : undefined } };
  const gpu = buildGpuScene(input({ cards: [{ card: c, w: 180, h: 150 }], selected: new Set(["c"]), linkedPorts: () => "",
    boardDraw: { ...boardDraw, kinds: new Set(["comfy"]), sources: () => [], build: () => ({ id: "c", kind: "text", x: 0, y: 0, w: 180, h: 150 }) as never } }));
  const rings = gpu.rects.filter(rect => rect.x + rect.w / 2 === 376);
  expect(rings.some(rect => rect.y + rect.h / 2 === 151)).toBe(true);
  if (version === 1) expect(rings.map(rect => rect.y + rect.h / 2)).toEqual([125, 151]);
});

describe("모습 열쇠", () => {
  it("어셋 SET 파일 수와 SET List 순서·폴더·태그는 GPU 텍스처 열쇠에 반영된다", () => {
    const a: SceneCard = { id: "a", kind: "set", x: 0, y: 0, setCfg: { folder: { kind: "asset", project: "A", path: "shots/one" }, tagsText: "hero" } };
    const b: SceneCard = { id: "b", kind: "set", x: 0, y: 0, setCfg: { folder: { projectId: "P", path: "render/two" } } };
    const list: SceneCard = { id: "list", kind: "list", x: 0, y: 0 };
    const options = input({ cards: [a, list].map(card => ({ card, w: 260, h: 250 })), listKind: () => "set",
      build: { ...build, cardsById: new Map([a, b, list].map(c => [c.id, c])), resolvedEdges: [a, b].map(c => ({ id: c.id, from: c.id, to: "list" })), assetFolderCounts: { a: 1 } } });
    const first = buildGpuScene(options);
    options.build.assetFolderCounts = { a: 2 }; list.listOrder = ["b", "a"];
    const changed = buildGpuScene(options);
    for (const id of ["a", "list"]) expect(changed.requests.find(r => r.id === id)?.key).not.toBe(first.requests.find(r => r.id === id)?.key);
    const item = buildBoardItem(list, { id: "list", x: 0, y: 0, w: 260, h: 250 }, options.build);
    expect(item).toMatchObject({ kind: "list", mode: "rows", color: "#e8c341", label: "폴더 2곳 · 어셋 1 · 라이브러리 1",
      rows: [{ text: "two", setRow: { asset: false, number: 1, parent: "render" } }, { text: "one", setRow: { asset: true, number: 2, parent: "shots", tags: "#hero" } }, { text: "폴더 2곳 · 어셋 1 · 라이브러리 1" }] });
  });
  it("위치·고름만 바뀌면 열쇠가 같고(다시 굽지 않음), 글이 바뀌면 달라진다", () => {
    const a = buildGpuScene(input()).requests.find((r) => r.id === "t")!;
    const moved = buildGpuScene(input({ cards: [{ card: text("t", 500), w: 260, h: 120 }], selected: new Set(["t"]) })).requests.find((r) => r.id === "t")!;
    expect(moved.key).toBe(a.key);
    const edited = buildGpuScene(input({ cards: [{ card: text("t", 0, "bye"), w: 260, h: 120 }] })).requests.find((r) => r.id === "t")!;
    expect(edited.key).not.toBe(a.key);
    const resized = buildGpuScene(input({ cards: [{ card: text("t", 0), w: 260, h: 160 }] })).requests.find((r) => r.id === "t")!;
    expect(resized.key).not.toBe(a.key);
  });

  it("고름은 테두리(셰이더 값)로만 — 노드 색 50% 2px, 서버에 없는 레퍼런스면 빨강 50% · 평소는 옅은 흰색 10%(Jay 12-04 시안 C·투명도 ③)", () => {
    const off = buildGpuScene(input()).cards[0];
    expect(off.border).toEqual([1, 1, 1, 0.1]); // scene.css .scene-card 평소 rgba(255, 255, 255, 0.1)
    expect(off.borderWidth).toBe(2);
    // 최종(★) 결과는 그림 안 금색 틀이 그 자리 — 흰 틀을 얹지 않는다(DOM 도 .linb-node.final 은 금색)
    const gen = { id: "g", kind: "generation", x: 0, y: 0, genId: "x" } as unknown as SceneCard;
    const finalGen = { x: { id: "x", status: "done", is_final: true, shared: false, is_mine: true, assets: [] } } as never;
    const fin = buildGpuScene(input({ cards: [{ card: gen, w: 260, h: 200 }], build: { ...build, genData: finalGen } })).cards[0];
    expect(fin.border[3]).toBe(0);
    const plain = buildGpuScene(input({ cards: [{ card: gen, w: 260, h: 200 }] })).cards[0];
    expect(plain.border).toEqual([1, 1, 1, 0.1]);
    const on = buildGpuScene(input({ selected: new Set(["t"]) })).cards[0];
    expect(on.border.slice(0, 3).map((v) => Math.round(v * 255))).toEqual([0xb5, 0x7a, 0xff]);
    expect(on.border[3]).toBe(0.5); // scene.css .scene-card.sel 자기 색 50%
    const ref = { id: "r", kind: "reference", x: 0, y: 0, refs: [] } as unknown as SceneCard;
    const red = buildGpuScene(input({ cards: [{ card: ref, w: 260, h: 195 }], selected: new Set(["r"]), offServer: new Set(["r"]) })).cards[0];
    expect(red.border.slice(0, 3).map((v) => Math.round(v * 255))).toEqual([0xff, 0x6b, 0x6b]);
    expect(red.border[3]).toBe(0.5); // .scene-card.sel.off-server 빨강 50%
  });

  it("stableKey 는 키 순서와 무관", () => {
    expect(stableKey({ b: 1, a: [1, { d: 2, c: 3 }] })).toBe(stableKey({ a: [1, { c: 3, d: 2 }], b: 1 }));
  });
});

describe("지원 판정", () => {
  it("문맥 없는 View는 undrawable 로 알린다 — 세트·Comfy는 그린다", () => {
    const m = buildGpuScene(input({ cards: [
      { card: text("t", 0), w: 260, h: 120 },
      { card: { id: "s", kind: "set", x: 0, y: 0, setCfg: { tagsText: "#a, b" } } as unknown as SceneCard, w: 260, h: 120 },
      { card: { id: "c", kind: "comfy", x: 0, y: 0 } as unknown as SceneCard, w: 260, h: 120 },
      { card: { id: "v", kind: "view", x: 0, y: 0 } as unknown as SceneCard, w: 260, h: 120 },
    ] }));
    expect(m.undrawable).toEqual(["v"]);
    expect(m.cards.map((c) => c.id)).toEqual(["t", "s", "c"]);
  });
});

describe("연결선", () => {
  it("무선 짝 Q 곡선도 끝과 가운데 굽힘을 그대로 편다", () => {
    const points = flattenPath("M 0 0 Q 50 40 100 0", 2);
    expect(points).toEqual([0, 0, 50, 20, 100, 0]);
  });
  it("합쳐짐(m1·m2) path 를 펴면 양 끝과 곧은 줄 끝이 그대로다", () => {
    const pts = flattenPath(edgePathMerged(100, 50, 400, 250, true, true));
    expect(pts.slice(0, 4)).toEqual([100, 50, 100 + 28 / 3, 50]);
    expect(pts.slice(-4)).toEqual([400 - 28 / 3, 250, 400, 250]);
  });

  it("클래스 우선순위는 CSS 순서 — 고른 레퍼런스 선은 파랑 1.6, 회색 기본선·우회 점선·가위 예고", () => {
    const sel = edgeStyle("scene-edge ref onsel");
    expect(sel.width).toBe(1.6);
    expect(sel.color.map((v) => Math.round(v * 255)).slice(0, 3)).toEqual([0x7f, 0xa9, 0xff]);
    expect(edgeStyle("scene-edge idle")).toMatchObject({ width: 1.2, dash: 0 });
    expect(edgeStyle("scene-edge bridge")).toMatchObject({ dash: 2, gap: 6 });
    const cut = edgeStyle("scene-edge idle cut");
    expect(cut.width).toBe(3);
    expect(cut.color[3]).toBe(1);
  });
});

describe("단순화(25% 이하)", () => {
  it("회색 끝 점·결과 수 배지는 hideLow 로 표시(GPU 판이 25% 이하에서 거른다), 고른 카드의 이름표·배지는 남긴다", () => {
    const gen = { id: "g", kind: "generation", x: 0, y: 0, genId: "x" } as unknown as SceneCard;
    const base = input({
      cards: [{ card: gen, w: 260, h: 260 }, { card: text("t", 300), w: 260, h: 120 }], selected: new Set(["t"]), variantCount: () => 3,
      dots: [{ x: 1, y: 1, cls: "scene-dot idle" }, { x: 2, y: 2, cls: "scene-dot ref" }],
    });
    const m = buildGpuScene(base);
    expect(m.quads.map((q) => q.id).sort()).toEqual(["label:t", "multi:g"]);
    expect(m.quads.filter((q) => !q.hideLow).map((q) => q.id)).toEqual(["label:t"]);
    expect(m.dots.filter((d) => !d.hideLow)).toHaveLength(1);
    const picked = buildGpuScene({ ...base, selected: new Set(["g"]) });
    expect(picked.quads.find((q) => q.id === "multi:g")?.hideLow).toBeUndefined();
  });

  it("결과 수 배지는 띄울 수가 1 이상일 때만 — 0 이면 없다 · 띄울 수는 휴지통 결과를 뺀 variantBadgeCount(Codex 재확인 01a1eda5 낮음)", async () => {
    const { variantBadgeCount } = await import("../src/lib/scenes");
    const gen = { id: "g", kind: "generation", x: 0, y: 0, genId: "a", genIds: ["a", "b"] } as unknown as SceneCard;
    const quads = (n: number) => buildGpuScene(input({ cards: [{ card: gen, w: 260, h: 260 }], variantCount: () => n })).quads.map((q) => q.id);
    expect(quads(1)).toEqual(["multi:g"]);
    expect(quads(0)).toEqual([]);
    const done = { status: "done" };
    const none = () => false;
    // 둘 다 살아 있음 = 2 · 하나만 있는 보통 카드 = 0(배지 없음) · 대표가 휴지통이고 하나 남음 = 1(결과 창 입구) · 둘 다 휴지통 = 0
    expect(variantBadgeCount(gen, { a: done, b: done }, none)).toBe(2);
    expect(variantBadgeCount({ genId: "a", genIds: ["a"] }, { a: done }, none)).toBe(0);
    expect(variantBadgeCount(gen, { a: { deleted: true }, b: done }, none)).toBe(1);
    expect(variantBadgeCount(gen, { a: done, b: { deleted: true } }, none)).toBe(0);
    expect(variantBadgeCount(gen, { a: { deleted: true }, b: { deleted: true } }, none)).toBe(0);
    // 휴지통 결과는 보통 서버 조회에서 '없음'으로 와 자료에서 지워진다(isGone) — 같은 규칙(Jay 11-18 '아직 9개')
    expect(variantBadgeCount(gen, { b: done }, (id) => id === "a")).toBe(1);
    expect(variantBadgeCount(gen, { a: done }, (id) => id === "b")).toBe(0);
    expect(variantBadgeCount(gen, {}, () => true)).toBe(0);
    expect(variantBadgeCount(gen, { b: done }, none)).toBe(2); // 답을 아직 못 받은 a 는 센다(곧 보일 것)
  });

  it("모습 열쇠는 짧은 해시 — 같은 값이면 같고 글이 한 자만 달라도 다르다", async () => {
    const { appearanceKey } = await import("../src/features/canvas/gpu/gpuScene");
    const long = "x".repeat(5000);
    expect(appearanceKey({ a: long })).toBe(appearanceKey({ a: long }));
    expect(appearanceKey({ a: long })).not.toBe(appearanceKey({ a: long + "y" }));
    expect(appearanceKey({ a: long }).length).toBeLessThan(24);
  });
});

describe("포트·쌓임(카드에 딸린 조각)", () => {
  const gen = { id: "g", kind: "generation", x: 100, y: 0, genId: "x" } as unknown as SceneCard;
  const ports = { linkedPorts: (id: string) => (id === "g" ? "in in-ref" : undefined), laneDelta: (lane: string) => ({ model: -30, ref: -10, text: 10, set: 30 })[lane] ?? 0, portGap: 24 };
  const rings = (m: ReturnType<typeof buildGpuScene>) => m.rects.filter((r) => r.owner === "g" && r.radius <= 8);

  it("고른 생성 카드 — 입력 네 칸(칸 색)·출력 하나의 빈 고리(지름 16·테두리 2), 자리는 카드 밖 24px·칸 어긋남", () => {
    const m = buildGpuScene(input({ cards: [{ card: gen, w: 260, h: 200 }], selected: new Set(["g"]), ...ports }));
    const r = rings(m);
    expect(r).toHaveLength(5);
    expect(r.every((x) => x.w === 16 && x.borderWidth === 2 && x.fill[3] === 0)).toBe(true);
    const ins = r.filter((x) => x.x + 8 === 100 - 24).map((x) => [x.y + 8, x.border.slice(0, 3).map((v) => Math.round(v * 255)).join(",")]);
    expect(ins).toEqual([[70, "255,184,77"], [90, "127,169,255"], [110, "181,122,255"], [130, "232,195,65"]]);
    expect(r.find((x) => x.x + 8 === 100 + 260 + 24)?.y).toBe(100 - 8);
  });

  it("고르지 않은 생성 카드 — 입력이 하나라도 이어졌으면 선 없는 칸만 회색 작은 빈 원(단순화에서 숨김), 아무 입력도 없으면 없음", () => {
    const m = buildGpuScene(input({ cards: [{ card: gen, w: 260, h: 200 }], ...ports }));
    const r = rings(m);
    expect(r.map((x) => x.y + 5)).toEqual([70, 110, 130]); // model·text·set (ref 는 이어짐)
    expect(r.every((x) => x.w === 10 && x.hideLow)).toBe(true);
    const none = buildGpuScene(input({ cards: [{ card: gen, w: 260, h: 200 }], ...ports, linkedPorts: () => undefined }));
    expect(rings(none)).toEqual([]);
  });

  it("이름표·결과 수 배지·빛은 그 카드에 딸린다(owner) — 그룹 이름표는 DOM이 맡는다", () => {
    const m = buildGpuScene(input({
      cards: [{ card: gen, w: 260, h: 200 }, { card: text("t", 0), w: 260, h: 120 }], selected: new Set(["t"]), glow: new Set(["g"]), variantCount: () => 2,
      groups: [{ id: "G", x: 0, y: -40, w: 600, h: 300, color: null, name: "묶음", count: 2, collapsed: false, selected: false }],
    }));
    expect(m.quads.find((q) => q.id === "label:t")?.owner).toBe("t");
    expect(m.quads.find((q) => q.id === "multi:g")?.owner).toBe("g");
    // 결과 수 배지 = 높이 26 · 카드 위 8px(이름표와 같은 줄) — DOM .scene-multi-badge 와 같은 자리(Jay 12-01)
    const badge = m.quads.find((q) => q.id === "multi:g")!;
    expect([badge.h, badge.y]).toEqual([26, 0 - 8 - 26]);
    // 평소 = 흰색, 고른 카드 = 라임(시안 5) — 모습이 달라 다시 굽는다(모습 열쇠가 다름)
    const keyOf = (selected: Set<string>) => buildGpuScene(input({
      cards: [{ card: gen, w: 260, h: 200 }, { card: text("t", 0), w: 260, h: 120 }], selected, glow: new Set(["g"]), variantCount: () => 2,
      groups: [{ id: "G", x: 0, y: -40, w: 600, h: 300, color: null, name: "묶음", count: 2, collapsed: false, selected: false }],
    })).requests.find((r) => r.id === "multi:g")!.key;
    expect(keyOf(new Set(["g"]))).not.toBe(keyOf(new Set(["t"])));
    expect(m.quads.find((q) => q.id === "group:G")).toBeUndefined();
    expect(m.rects.some(rect => rect.x === 0 && rect.y === -40 && rect.w === 600)).toBe(true);
    expect(m.rects.filter((r) => r.owner === "g")).toHaveLength(2); // 빛 두 겹
  });
});

describe("필터 스포트라이트(Jay 12-03 시안 A · 1.35배+떠오름)", () => {
  const gen = { id: "g", kind: "generation", x: 100, y: 100, genId: "x" } as unknown as SceneCard;
  const cards = [{ card: gen, w: 200, h: 100 }, { card: text("t", 400), w: 260, h: 120 }];
  const base = input({ cards, variantCount: () => 2, selected: new Set(["t"]),
    lines: [{ d: "M 0 0 L 10 0", cls: "scene-edge idle spot-rest" }, { d: "M 0 0 L 10 0", cls: "scene-edge idle" }],
    dots: [{ x: 1, y: 1, cls: "scene-dot idle spot-rest" }, { x: 2, y: 2, cls: "scene-dot idle" }],
    groups: [{ id: "G", x: 0, y: 0, w: 50, h: 50, color: null, name: "", count: 0, collapsed: false, selected: false, dim: true }] });

  it("꺼져 있으면 아무것도 흐리지 않고 크기도 그대로", () => {
    const m = buildGpuScene({ ...base, lines: [], dots: [], groups: [] });
    expect(m.cards.map((c) => [c.x, c.y, c.w, c.h, !!c.dim])).toEqual([[100, 100, 200, 100, false], [400, 0, 260, 120, false]]);
    expect([...m.rects, ...m.quads].some((r) => r.dim)).toBe(false);
  });

  it("안 맞는 카드는 몸통·딸린 조각(이름표)까지 흐림 · 그룹 틀·선·끝 점은 받은 표시대로", () => {
    const m = buildGpuScene({ ...base, spot: { color: "#ff453a", hit: new Set(["g"]) } });
    const t = m.cards.find((c) => c.id === "t")!;
    expect([t.dim, t.x, t.w]).toEqual([true, 400, 260]);
    expect(m.quads.find((q) => q.id === "label:t")?.dim).toBe(true);
    expect(m.rects[0].dim).toBe(true); // 그룹 틀
    expect(m.lines[0].color[3]).toBeCloseTo(0.5 * 0.07);
    expect(m.lines[0].color[0]).toBe(m.lines[0].color[1]); // 흑백
    expect(m.lines[1].color[3]).toBe(0.5);
    expect(m.dots.map((d) => !!d.dim)).toEqual([true, false]);
  });

  it("맞는 카드는 필터 색 테두리 + 빛·그림자 + 가운데 기준 1.35배·위로 3px — 결과 수 배지도 같이 커지고 구운 크기는 그대로", () => {
    const m = buildGpuScene({ ...base, spot: { color: "#ff453a", hit: new Set(["g"]) } });
    const g = m.cards.find((c) => c.id === "g")!;
    expect(g.previewBorder).toEqual({ on: g.border, off: g.border });
    expect(g.dim).toBeFalsy();
    expect(g.border.slice(0, 3).map((v) => Math.round(v * 255))).toEqual([0xff, 0x45, 0x3a]);
    // 가운데 (200,150) 기준 — 폭 270·높이 135, 위로 3
    [200 - 135, 150 - 67.5 - 3, 270, 135].forEach((v, i) => expect([g.x, g.y, g.w, g.h][i]).toBeCloseTo(v));
    expect(g.borderWidth).toBeCloseTo(2 * 1.35);
    const owned = m.rects.filter((r) => r.owner === "g");
    expect(owned.filter((r) => r.under)).toHaveLength(3); // 그림자 = 카드 밑
    expect(owned.filter((r) => !r.under && r.border[0] === g.border[0])).toHaveLength(2); // 빛 두 겹(필터 색)
    const badge = m.quads.find((q) => q.id === "multi:g")!;
    const baked = m.requests.find((r) => r.id === "multi:g")!;
    expect(badge.h).toBeCloseTo(26 * 1.35);
    expect(baked.h).toBe(26);
    expect(badge.y).toBeCloseTo(150 + (100 - 8 - 26 - 150) * 1.35 - 3);
  });

  it("색이 없으면(S·T) 강조색 테두리", () => {
    const m = buildGpuScene({ ...base, spot: { color: null, hit: new Set(["g"]) } });
    expect(m.cards.find((c) => c.id === "g")!.border.slice(0, 3).map((v) => Math.round(v * 255))).toEqual([0xc4, 0xe8, 0x4a]);
  });
});

it("v3 GPU 포트 순서·자리·색은 DOM이 읽는 공통 포트와 같다", () => {
  const f = v3Fixture(), card = { ...f.card, x: 400, y: 50, w: 180, h: 220 };
  const gpu = buildGpuScene(input({ cards: [{ card, w: 180, h: 220 }], selected: new Set([card.id]), linkedPorts: () => "",
    boardDraw: { ...boardDraw, kinds: new Set(["comfy"]), sources: () => [], build: () => ({ id: card.id, kind: "text", x: 0, y: 0, w: 180, h: 220 }) as never } }));
  const ports = comfyInputPorts(card.comfyCfg), rings = gpu.rects.filter(rect => rect.x + rect.w / 2 === 376);
  expect(ports.map(port => port.label)).toEqual(["Ref 1", "Ref 2", "Text 1", "Text 2", "SET"]);
  expect(rings.map(rect => rect.y + rect.h / 2)).toEqual(ports.map(port => card.y + card.h / 2 + comfyPortDelta(card, port.key)));
  expect(rings[0].border).toEqual(rings[1].border); expect(rings[2].border).toEqual(rings[3].border); expect(rings[0].border).not.toEqual(rings[2].border);
});

it("U8 unified drawing uses the precise curve while the legacy renderer keeps 16 segments", () => {
  const input = { lines: [{ d: "M 284 440 C 5570 440, 5570 10520, 10856 10520", cls: "scene-edge" }], dots: [] };
  const legacy = buildGpuConnections(input);
  const precise = buildGpuConnections({ ...input, curveTolerance: .5 }, legacy);
  expect(legacy.lines[0].points.length).toBe(34);
  expect(precise.lines[0].points).toEqual(new Float32Array(flattenPath(input.lines[0].d, 16, .5)));
  expect(buildGpuConnections({ ...input, curveTolerance: .5 }, precise).lines[0]).toBe(precise.lines[0]);
});

it("U8b non-finite adaptive cubic emits its endpoint without subdivision", () => {
  expect(flattenPath("M 0 0 C NaN 1 2 3 4 5", 16, .5)).toEqual([0, 0, 4, 5]);
  expect(flattenPath("M 0 0 Q Infinity 1 4 5", 16, .5)).toEqual([0, 0, 4, 5]);
});

it("U8b connection identities survive insertion and legacy no-id append stays valid", () => {
  const a = { id: "a", d: "M 0 0 C 5 0 5 10 10 10", cls: "scene-edge" }, b = { ...a, id: "b", d: "M 0 20 L 10 20" };
  const first = buildGpuConnections({ lines: [a], dots: [], curveTolerance: .5 });
  const next = buildGpuConnections({ lines: [b, a], dots: [], curveTolerance: .5 }, first);
  expect(next.lines[1]).toBe(first.lines[0]);
  const old = buildGpuConnections({ lines: [{ d: a.d, cls: a.cls }], dots: [] });
  expect(buildGpuConnections({ lines: [a, b].map(({ d, cls }) => ({ d, cls })), dots: [] }, old).lines).toHaveLength(2);
});

it("U18 2차: 닿는 선이 없으면 연결 배열도 그대로여서 renderer 전체 비교를 건너뛴다", () => {
  const input = { curveTolerance: .5, lines: [{ id: "e", d: "M 0 0 L 100 100", cls: "scene-edge ref" }], dots: [{ x: 0, y: 0, cls: "scene-dot ref" }] };
  const first = buildGpuConnections(input);
  expect(buildGpuConnections({ ...input, lines: [...input.lines], dots: [...input.dots] }, first)).toBe(first);
  const moved = buildGpuConnections({ ...input, lines: [{ ...input.lines[0], d: "M 10 0 L 100 100" }] }, first);
  expect(moved).not.toBe(first); expect(moved.dots[0]).toBe(first.dots[0]);
});

it("U13 sparse model metadata identifies only edited cards and rejects reordered slots", () => {
  const cards = Array.from({ length: 2000 }, (_, i) => ({ card: text("c" + i, i * 300), w: 200, h: 120 }));
  const make = vi.fn(boardDraw.build), opts = input({ cards, boardDraw: { ...boardDraw, build: make } });
  const original = buildGpuScene(opts);
  const changed = { ...cards[999], card: { ...cards[999].card, text: "new content" }, h: 160 };
  const nextInput = { ...opts, cards: cards.map((card, i) => i === 999 ? changed : card) };
  make.mockClear();
  const next = patchGpuSceneCards(original, nextInput, new Set(["c999"]), cards.map(c => c.card.id));
  expect(make).toHaveBeenCalledTimes(1); expect(next.cards[0]).toBe(original.cards[0]);
  expect(gpuScenePatch(next)?.base).toBe(original.cards);
  expect(gpuScenePatch(next)?.cards.map(c => c.id)).toEqual(["c999"]);
  expect(gpuScenePatch(next)?.requests.map(r => r.id)).toContain("c999");
  const full = buildGpuScene(nextInput);
  expect(next.cards).toEqual(full.cards);
  expect(next.requests.map(r => [r.id, r.key]).sort()).toEqual(full.requests.map(r => [r.id, r.key]).sort());
  const reordered = patchGpuSceneCards(original, nextInput, new Set(["c999"]), cards.map(c => c.card.id).reverse());
  expect(gpuScenePatch(reordered)).toBeUndefined();
});
