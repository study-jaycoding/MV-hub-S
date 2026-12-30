// 판 한 장 그림판의 그릴 것 만들기·그리기(docs/status/캔버스_보드그림판_2026-11-10.md) — 기록하는 가짜 2D 문맥으로 종류별 호출을 본다.
import { beforeEach, describe, expect, it } from "vitest";
import { displayRefThumb, thumbOf } from "../src/lib/media";
import { boardItemSources, buildBoardItem, drawBoardItem, type BoardBuildContext, type BoardItem } from "../src/lib/boardCanvasDraw";
import type { SceneCard } from "../src/lib/scenes";

const statuses = { map: {} as Record<string, string | undefined> };

function recorder() {
  const calls: Array<[string, ...unknown[]]> = [];
  const state: Record<string, unknown> = { fillStyle: "", strokeStyle: "", font: "", lineWidth: 1, globalAlpha: 1, textAlign: "left", textBaseline: "alphabetic" };
  const g = new Proxy(state, {
    get(target, key: string) {
      if (key === "measureText") return (s: string) => ({ width: s.length * 6 });
      if (key in target) return target[key];
      return (...args: unknown[]) => { calls.push([key, ...args]); };
    },
    set(target, key: string, value) {
      target[key] = value;
      if (key === "strokeStyle") calls.push([key, value]);
      if (key === "globalAlpha") calls.push(["alpha", value]);
      return true;
    },
  });
  return { g: g as never, calls, texts: () => calls.filter((c) => c[0] === "fillText").map((c) => String(c[1])), count: (name: string) => calls.filter((c) => c[0] === name).length };
}
const img = { naturalWidth: 100, naturalHeight: 100 } as unknown as HTMLImageElement;
const box = (id = "c") => ({ id, x: 0, y: 0, w: 260, h: 200 });
const ctx = (over: Partial<BoardBuildContext> = {}): BoardBuildContext => ({
  workspaceId: "ws", fill: true, cardsById: new Map(), resolvedEdges: [], genData: {},
  filters: { typeFilter: "all", colorFilter: new Set(), tagFilter: new Set(), sharedOnly: false, commentOnly: false, finalOnly: false } as never,
  folderSel: null, modelBlocked: () => false, waiting: () => false, genMissing: () => false, genKnown: () => true, disabled: () => false,
  hideFailed: false, lastViewedCardId: null, logo: "/logo.svg",
  refStatus: (_ws, r) => statuses.map[r.file_path] as never, refHeldTitle: () => undefined, ...over,
});
const gen = (id: string, patch: Record<string, unknown> = {}) => ({
  id, status: "done", prompt: "p", shared: false, is_final: false, is_held: false, color: null, tags: [],
  assets: [{ id: "a", generation_id: id, type: "image", file_path: `/${id}.png`, thumbnail_path: null }], ...patch,
});
const refCard = (id: string, refs: Array<Record<string, unknown>>) => ({ id, kind: "reference", x: 0, y: 0, refs }) as unknown as SceneCard;

it("GPU Render uses the connected card's selected output instead of the generation's first asset", () => {
  const source = { id:"source", kind:"generation", genId:"g", genIds:["g"], x:0, y:0,
    selected_output:{ generation_id:"g", file_path:"/media/picked.mp4" } } as SceneCard;
  const render = { id:"render", kind:"render", x:0, y:100 } as SceneCard;
  const generation = gen("g", { assets:[{ type:"image", file_path:"/media/first.png" },
    { type:"video", file_path:"/media/picked.mp4", thumbnail_path:"/media/picked-poster.jpg" }] });
  const item = buildBoardItem(render, box("render"), ctx({ cardsById:new Map([[source.id,source],[render.id,render]]),
    resolvedEdges:[{ from:source.id, to:render.id }], genData:{ g:generation } as never }))!;
  expect(boardItemSources(item).join(" ")).toContain("picked-poster");
  expect(boardItemSources(item).join(" ")).not.toContain("first.png");
});

beforeEach(() => {
  statuses.map = {};
});

it("같은 SET의 연결과 KT 목록만 달라져도 GPU 그림이 바뀐다", () => {
  const card: SceneCard = { id: "s", kind: "set", x: 0, y: 0 };
  const paint = (names?: string[], issue?: string) => {
    const item = buildBoardItem(card, box("s"), ctx({ setShots: names && new Map([["s", { names, issue }]]) }))!;
    const draw = recorder();
    drawBoardItem(draw.g, item, () => null);
    if (issue) {
      expect(draw.calls.filter(([key]) => key === "setLineDash")).toEqual([["setLineDash", [3, 2]]]);
      expect(draw.calls).toContainEqual(["strokeStyle", "#ff6b6b"]);
    }
    return draw.texts();
  };
  expect(paint()).not.toContain("KT 샷");
  expect(paint([])).toContain("KT 샷 고르기");
  expect(paint(["P", "S", "C"])).toEqual(expect.arrayContaining(["P", "S", "C"]));
  expect(paint(["P", "S", "C"], "KT에 없는 샷")).toContain("KT에 없는 샷");
});

it("어셋 SET의 GPU 그림도 머리띠 ASSET 알약·재귀 파일 수(숫자만)를 그리고 수가 바뀌면 자료가 달라진다", () => {
  const card = { id: "s", kind: "set", x: 0, y: 0, setCfg: { folder: { kind: "asset", project: "manual", path: "" } } } as SceneCard;
  const item = buildBoardItem(card, box("s"), ctx({ assetFolderCounts: { s: 3 } }))!;
  expect(item).toMatchObject({ kind: "set", project: "manual", steps: ["루트"], asset: true, assetCount: 3 });
  const draw = recorder(); drawBoardItem(draw.g, item, () => null);
  expect(draw.texts()).toEqual(expect.arrayContaining(["ASSET", "3"]));
  expect(draw.texts().some((s) => s.includes("파일"))).toBe(false);
  const unknown = buildBoardItem(card, box("s"), ctx())!;
  expect(unknown).not.toEqual(item);
  const missing = recorder(); drawBoardItem(missing.g, unknown, () => null);
  expect(missing.texts()).toContain("ASSET");
  expect(missing.texts()).not.toContain("3");
});

describe("레퍼런스", () => {
  it("한 장 그림은 그림 주소를 쓰고, 그림이 오면 그리고 안 오면 빗금 자리표시", () => {
    const item = buildBoardItem(refCard("r", [{ type: "image", file_path: "asset:p|a.png", name: "a" }]), box("r"), ctx())!;
    expect(item).toMatchObject({ kind: "reference", single: true });
    expect(boardItemSources(item)).toHaveLength(1);
    const withImage = recorder();
    drawBoardItem(withImage.g, item, () => img);
    expect(withImage.count("drawImage")).toBe(1);
    const loading = recorder();
    drawBoardItem(loading.g, item, () => null);
    expect(loading.count("drawImage")).toBe(0);
    expect(loading.count("stroke")).toBeGreaterThan(0); // 빗금
  });

  it("영상·오디오 레퍼런스도 그린다 — 영상은 썸네일 위 ▶, 오디오는 🎵 음표 타일(GPU 판, 재생은 덧판의 몫)", () => {
    const mixed = buildBoardItem(refCard("r", [{ type: "image", file_path: "asset:p|a.png" }, { type: "video", file_path: "asset:p|v.mp4" }]), box(), ctx())!;
    const r = recorder();
    drawBoardItem(r.g, mixed, () => img);
    expect(r.texts()).toContain("▶");
    // 한 장 오디오 = 생성 노드처럼 🎵 + 가운데 ▶ — 그림 주소를 부르지도 그리지도 않는다(Jay 12-11)
    const audio = buildBoardItem(refCard("r", [{ type: "audio", file_path: "asset:p|s.mp3" }]), box(), ctx())!;
    expect(boardItemSources(audio)).toEqual([]);
    const a = recorder();
    drawBoardItem(a.g, audio, () => img);
    expect(a.texts()).toEqual(expect.arrayContaining(["🎵", "▶"]));
    expect(a.count("drawImage")).toBe(0);
    // 여러 장 칸 = 작은 🎵 + 오른쪽 아래 ♪
    const grid = buildBoardItem(refCard("r", [{ type: "image", file_path: "asset:p|a.png" }, { type: "audio", file_path: "asset:p|s.mp3" }]), box(), ctx())!;
    const gr = recorder();
    drawBoardItem(gr.g, grid, () => img);
    expect(gr.texts()).toEqual(expect.arrayContaining(["🎵", "♪"]));
    expect(gr.count("drawImage")).toBe(1);
  });

  it("서버에 없음은 붉은 빗금·안내 글, '이 PC 에만'은 그림 위 마크 — 그림 주소를 부르지 않는다", () => {
    statuses.map["asset:p|gone.png"] = "missing";
    statuses.map["asset:p|mine.png"] = "local";
    const gone = buildBoardItem(refCard("r", [{ type: "image", file_path: "asset:p|gone.png", name: "gone.png" }]), box(), ctx())!;
    expect(boardItemSources(gone)).toEqual([]);
    const r = recorder();
    drawBoardItem(r.g, gone, () => img);
    expect(r.texts()).toEqual(expect.arrayContaining(["서버에 없음", "gone.png"]));
    const mine = buildBoardItem(refCard("r", [{ type: "image", file_path: "asset:p|mine.png" }]), box(), ctx())!;
    const m = recorder();
    drawBoardItem(m.g, mine, () => img);
    expect(m.calls.some((c) => c[0] === "stroke" && m.calls.indexOf(c) > m.calls.findIndex((x) => x[0] === "drawImage"))).toBe(true); // 그림 뒤에 마크
    expect(m.calls.slice(m.calls.findIndex((x) => x[0] === "drawImage")).filter((c) => c[0] === "arc")).toHaveLength(4); // 진짜 카드의 구름 빗금(CloudOffIcon) 원호 넷
  });

  it("한 장 그림 칸 높이 = 진짜 카드의 thumbRatio(보기 창 Layout), 없으면 4:3 — 비율이 바뀌면 자료(굽기 열쇠)도 바뀐다", () => {
    const one = refCard("r", [{ type: "image", file_path: "asset:p|a.png" }]);
    const clipOf = (item: BoardItem) => { const r = recorder(); drawBoardItem(r.g, item, () => img); return r.calls.find((c) => c[0] === "rect"); };
    const wide = buildBoardItem(one, box("r"), ctx({ refThumbRatio: () => 2 }))!;
    expect(wide).toMatchObject({ ratio: 2 });
    expect(clipOf(wide)).toEqual(["rect", 2, 2, 256, 128]); // 260-2×2 = 256 폭, 256/2
    const plain = buildBoardItem(one, box("r"), ctx())!;
    expect(clipOf(plain)).toEqual(["rect", 2, 2, 256, 192]); // CSS 기본 4:3
    expect(plain).not.toEqual(wide);
    const many = buildBoardItem(refCard("r", [{ type: "image", file_path: "asset:p|a.png" }, { type: "image", file_path: "asset:p|b.png" }]), box("r"), ctx({ refThumbRatio: () => 2 }))!;
    expect(many).not.toHaveProperty("ratio"); // 여러 장 격자는 비율을 따르지 않는다(ReferenceCard 의 single 갈래와 같게)
  });

  it("여러 장은 3열 격자로 장마다 그린다", () => {
    const item = buildBoardItem(refCard("r", [1, 2, 3, 4].map((n) => ({ type: "image", file_path: `asset:p|${n}.png` }))), box(), ctx())!;
    expect(item).toMatchObject({ single: false });
    const r = recorder();
    drawBoardItem(r.g, item, () => img);
    expect(r.count("drawImage")).toBe(4);
  });

  it("빈 레퍼런스(refs: [])는 굽다가 멈추지 않는다 — DOM 처럼 빈 몸통(그림·글 없음)", () => {
    const item = buildBoardItem(refCard("r", []), box(), ctx())!;
    expect(item).toMatchObject({ kind: "reference", tiles: [] });
    const r = recorder();
    expect(() => drawBoardItem(r.g, item, () => img)).not.toThrow();
    expect(r.count("drawImage")).toBe(0);
    expect(r.texts()).toEqual([]);
  });
});

describe("글·모델", () => {
  it("글은 줄바꿈해 그리고, 이어진 레퍼런스가 있는 @토큰만 테두리 있는 알약(없으면 그냥 글자 — TextCard 와 같게)", () => {
    const text = { id: "t", kind: "text", x: 0, y: 0, text: "hello @image2 world" } as SceneCard;
    const bare = recorder();
    drawBoardItem(bare.g, buildBoardItem(text, box(), ctx())!, () => null);
    expect(bare.texts()).toEqual(expect.arrayContaining(["hello", "@image2", "world"]));
    expect(bare.count("stroke")).toBe(0);
    const ref = refCard("r1", [{ type: "image", file_path: "asset:p|a.png" }, { type: "image", file_path: "asset:p|b.png" }]);
    const linked = buildBoardItem(text, box(), ctx({ cardsById: new Map([["r1", ref], ["t", text]]), resolvedEdges: [{ id: "e", from: "r1", to: "t" }] as never }))!;
    expect(boardItemSources(linked)).toHaveLength(2);
    const r = recorder();
    drawBoardItem(r.g, linked, () => img);
    expect(r.texts()).toContain("@image2");
    expect(r.count("stroke")).toBeGreaterThan(0);
  });

  it("KT 결과를 이은 글도 New 처럼 번호 알약을 그린다", () => {
    const text = { id: "t", kind: "text", x: 0, y: 0, text: "@image1" } as SceneCard;
    const kt = { id: "k", kind: "kt", x: 0, y: 0, genId: "g" } as SceneCard;
    const item = buildBoardItem(text, box(), ctx({ cardsById: new Map([["k", kt], ["t", text]]), resolvedEdges: [{ id: "e", from: "k", to: "t" }] as never, genData: { g: gen("g") } as never }))!;
    expect(boardItemSources(item)).toHaveLength(1);
  });

  it("자기 글이 비면 이어 들어온 글을 보이고, 둘 다 없으면 '텍스트 입력'", () => {
    const src = { id: "s", kind: "text", x: 0, y: 0, text: "from upstream" } as SceneCard;
    const t = { id: "t", kind: "text", x: 0, y: 100, text: "" } as SceneCard;
    const item = buildBoardItem(t, box(), ctx({ cardsById: new Map([["s", src], ["t", t]]), resolvedEdges: [{ id: "e", from: "s", to: "t" }] as never }))!;
    expect(item).toMatchObject({ kind: "text", text: "from upstream" });
    const empty = recorder();
    drawBoardItem(empty.g, buildBoardItem(t, box(), ctx())!, () => null);
    expect(empty.texts()).toEqual(["텍스트 입력"]);
  });

  it("모델은 이름·종류·옵션 줄, 쓸 수 없는 모델은 '사용 불가', 설정 전은 '모델 설정'", () => {
    const card = { id: "m", kind: "model", x: 0, y: 0, modelCfg: { model: "seedance", modelName: "Seedance 2.5", type: "video", params: { aspect_ratio: "16:9" } } } as unknown as SceneCard;
    const r = recorder();
    drawBoardItem(r.g, buildBoardItem(card, box(), ctx({ modelBlocked: () => true }))!, () => null);
    expect(r.texts()).toEqual(expect.arrayContaining(["Seedance 2.5", "VIDEO", "사용 불가"]));
    expect(r.texts().length).toBeGreaterThanOrEqual(5); // 옵션 라벨·값
    const empty = recorder();
    drawBoardItem(empty.g, buildBoardItem({ id: "m", kind: "model", x: 0, y: 0 } as SceneCard, box(), ctx())!, () => null);
    expect(empty.texts()).toEqual(["모델 설정"]);
  });
});

describe("리스트", () => {
  it("레퍼런스를 모은 리스트는 대표 썸네일 격자·장수 배지, 빈 리스트는 안내 두 줄", () => {
    const cards = new Map<string, SceneCard>([
      ["r1", refCard("r1", [{ type: "image", file_path: "asset:p|1.png" }, { type: "image", file_path: "asset:p|2.png" }])],
      ["r2", refCard("r2", [{ type: "image", file_path: "asset:p|3.png" }])],
      ["L", { id: "L", kind: "list", x: 0, y: 0 } as SceneCard],
    ]);
    const edges = [{ id: "e1", from: "r1", to: "L" }, { id: "e2", from: "r2", to: "L" }] as never;
    const item = buildBoardItem(cards.get("L")!, box("L"), ctx({ cardsById: cards, resolvedEdges: edges }))!;
    expect(item).toMatchObject({ kind: "list", mode: "thumbs" });
    const r = recorder();
    drawBoardItem(r.g, item, () => img);
    expect(r.count("drawImage")).toBe(2);
    expect(r.texts()).toContain("2"); // 장수 배지
    const empty = recorder();
    drawBoardItem(empty.g, buildBoardItem({ id: "E", kind: "list", x: 0, y: 0 } as SceneCard, box("E"), ctx({ cardsById: new Map() }))!, () => null);
    expect(empty.texts()).toEqual(["생성/텍스트/레퍼런스", "노드 연결"]);
  });

  it("생성물 리스트 줄의 ▤ 수는 휴지통에 간 결과를 뺀다 — 카드 기록에는 남는다(Jay 11-18)", () => {
    const cards = new Map<string, SceneCard>([
      ["g1", { id: "g1", kind: "generation", x: 0, y: 0, genId: "a", genIds: ["a", "b", "c"] } as SceneCard],
      ["L", { id: "L", kind: "list", x: 0, y: 0 } as SceneCard],
    ]);
    const edges = [{ id: "e1", from: "g1", to: "L" }] as never;
    const genData = { a: gen("a"), b: gen("b"), c: gen("c", { deleted: true }) } as never;
    const item = buildBoardItem(cards.get("L")!, box("L"), ctx({ cardsById: cards, resolvedEdges: edges, genData }))!;
    expect(item).toMatchObject({ kind: "list", mode: "rows" });
    expect((item as unknown as { rows: Array<{ badge?: string }> }).rows[0].badge).toBe("▤ 2");
    // 휴지통 결과는 보통 서버 조회에서 '없음'으로 와 자료에서 지워진다(genMissing) — 그것도 뺀다(Jay 11-18 '아직 9개')
    const gone = buildBoardItem(cards.get("L")!, box("L"), ctx({
      cardsById: cards, resolvedEdges: edges, genData: { a: gen("a"), b: gen("b") } as never, genMissing: (id) => id === "c",
    }))!;
    expect((gone as unknown as { rows: Array<{ badge?: string }> }).rows[0].badge).toBe("▤ 2");
  });
});

describe("생성", () => {
  const card = (patch: Record<string, unknown> = {}) => ({ id: "g", kind: "generation", x: 0, y: 0, ...patch }) as unknown as SceneCard;
  const state = (c: SceneCard, over: Partial<BoardBuildContext> = {}) => (buildBoardItem(c, box("g"), ctx(over)) as (BoardItem & { state?: string }) | null)?.state ?? null;

  it("공유 Comfy 결과는 로고까지 불러오고 선택할 때 숨긴다", () => {
    const genData = { x: gen("x", { model: "comfy" }) } as never;
    const build = (sel: boolean) => buildBoardItem(card({ genId: "x" }), box("g"), ctx({ genData, isSelected: () => sel }))!;
    const item = build(false);
    expect(boardItemSources(item)).toHaveLength(2);
    const r = recorder();
    drawBoardItem(r.g, item, () => img);
    expect(r.count("drawImage")).toBe(2);
    expect(boardItemSources(build(true))).toHaveLength(1);
  });

  it("GenerationCard 와 같은 갈래 — 빈 카드·대기·삭제됨·실패·답 전·생성 중·완료", () => {
    expect(state(card())).toBe("empty");
    expect(state(card({ genId: "x" }), { waiting: () => true })).toBe("loading");
    expect(state(card({ genId: "x" }), { genMissing: () => true })).toBe("deleted");
    expect(state(card({ genId: "x" }), { genData: { x: gen("x", { status: "failed" }) } as never })).toBe("fail");
    expect(state(card({ genId: "x" }), { genKnown: () => false })).toBe("blank");
    expect(state(card({ genId: "x" }), { genData: { x: gen("x", { status: "running" }) } as never })).toBe("loading");
    expect(state(card({ genId: "x" }), { genData: { x: gen("x") } as never })).toBe("done");
  });

  it("완료는 결과 그림·S 배지·색 띠, 필터에 안 맞으면 흐리게(0.12) — 영상 ▶·비활성(흑백·빗금)·마지막 열람 배지도 그린다", () => {
    const item = buildBoardItem(card({ genId: "x" }), box("g"), ctx({ genData: { x: gen("x", { shared: true, color: "#ff0000" }) } as never }))!;
    expect(boardItemSources(item)).toHaveLength(1);
    const r = recorder();
    drawBoardItem(r.g, item, () => img);
    expect(r.count("drawImage")).toBe(1);
    expect(r.texts()).toContain("S");
    expect(r.calls.some((c) => c[0] === "fillRect" && c[4] === 9)).toBe(true); // 색 띠 9px
    const dim = buildBoardItem(card({ genId: "x" }), box("g"), ctx({ genData: { x: gen("x") } as never, filters: { typeFilter: "video", colorFilter: new Set(), tagFilter: new Set(), sharedOnly: false, commentOnly: false, finalOnly: false } as never }))!;
    const d = recorder();
    drawBoardItem(d.g, dim, () => img);
    expect(d.calls).toContainEqual(["alpha", 0.12]);
    const vid = buildBoardItem(card({ genId: "x" }), box("g"), ctx({ genData: { x: gen("x", { assets: [{ type: "video", file_path: "/v.mp4" }] }) } as never }))!;
    const v = recorder();
    drawBoardItem(v.g, vid, () => img);
    expect(v.texts()).toContain("▶");
    // 오디오 생성 노드 = DOM(HistoryBoardNode)처럼 🎵 타일 + ▶ — 그림을 부르지 않는다
    const aud = buildBoardItem(card({ genId: "x" }), box("g"), ctx({ genData: { x: gen("x", { assets: [{ type: "audio", file_path: "/s.mp3" }] }) } as never }))!;
    expect(boardItemSources(aud)).toEqual([]);
    const au = recorder();
    drawBoardItem(au.g, aud, () => img);
    expect(au.texts()).toEqual(expect.arrayContaining(["🎵", "▶"]));
    expect(au.texts()).not.toContain("♪");
    expect(au.count("drawImage")).toBe(0);
    const off = buildBoardItem(card({ genId: "x" }), box("g"), ctx({ genData: { x: gen("x") } as never, disabled: () => true }))!;
    expect(off).toMatchObject({ disabled: true, sel: false });
    const o = recorder();
    drawBoardItem(o.g, off, () => img);
    expect(o.calls.some((c) => c[0] === "drawImage")).toBe(true);
    const seen = buildBoardItem(card({ genId: "x" }), box("g"), ctx({ genData: { x: gen("x") } as never, lastViewedCardId: "g" }))!;
    const s = recorder();
    drawBoardItem(s.g, seen, () => img);
    expect(s.texts()).toContain("Last viewed");
  });

  it("제출 확인 필요 = 확인 쪽지(Jay 2026-11-26) — 로고 없이 ?·제목·결론, Hide failed 는 실패로 끝난 것만 흐린다", () => {
    const recovery = (status: string) => gen("x", { status, execution_phase: "recovery_required", error: "HF 확인 필요", recovery_probe_status: "unreachable", assets: [] });
    const item = buildBoardItem(card({ genId: "x" }), box("g"), ctx({ genData: { x: recovery("running") } as never, hideFailed: true }))!;
    expect(item).toMatchObject({ state: "recovery", label: "제출 여부 미확인", sub: "자동 재실행 안 함", note: "자동 확인 불가 · 필요 없으면 지우기", dim: false });
    expect(boardItemSources(item)).toHaveLength(0); // 생성 중 로고를 불러오지 않는다
    const r = recorder();
    drawBoardItem(r.g, item, () => img);
    expect(r.count("drawImage")).toBe(0);
    expect(r.texts()).toEqual(expect.arrayContaining(["?", "제출 여부 미확인", "자동 재실행 안 함", "자동 확인 불가 · 필요 없으면 지우기"]));
    const failed = buildBoardItem(card({ genId: "x" }), box("g"), ctx({ genData: { x: recovery("failed") } as never, hideFailed: true }))!;
    expect(failed).toMatchObject({ state: "recovery", dim: true });
    expect(state(card({ genId: "x" }), { genData: { x: gen("x", { status: "running", execution_phase: "tracking" }) } as never })).toBe("loading");
  });

  it("공유 안 된 남의 결과·비활성은 고르면 원래 크기 — 고름이 모습 열쇠에 들어가는 것은 이 둘뿐", () => {
    const theirs = gen("x", { shared: false, is_mine: false } as never);
    const a = buildBoardItem(card({ genId: "x" }), box("g"), ctx({ genData: { x: theirs } as never, isSelected: () => true }))!;
    expect(a).toMatchObject({ unshared: true, sel: true });
    const mine = buildBoardItem(card({ genId: "x" }), box("g"), ctx({ genData: { x: gen("x", { is_mine: true } as never) } as never, isSelected: () => true }))!;
    expect(mine).toMatchObject({ unshared: false, sel: false });
  });

  it("제목(head)은 지원 종류 — 글·색·크기를 그린다", () => {
    const head = buildBoardItem({ id: "h", kind: "head", x: 0, y: 0, text: "1장\n바다", color: "#ff0000", fontSize: 40 } as never, box("h"), ctx())!;
    expect(head).toMatchObject({ kind: "head", text: "1장\n바다", color: "#ff0000", fontSize: 40 });
    const r = recorder();
    drawBoardItem(r.g, head, () => null);
    expect(r.texts()).toEqual(["1장", "바다"]);
  });

  it("F: GPU 제목도 글꼴·굵기·기울임·정렬과 두 줄의 밑줄·취소선을 그린다", () => {
    const item = buildBoardItem({ id: "h", kind: "head", x: 0, y: 0, text: "제목\n두줄", fontSize: 40, fontFamily: "mono", bold: false, italic: true, align: "right", underline: true, strike: true } as SceneCard, box("h"), ctx())!;
    const r = recorder(); drawBoardItem(r.g, item, () => null);
    expect((r.g as CanvasRenderingContext2D).font).toBe('italic 500 40px Consolas, "D2Coding", monospace');
    expect((r.g as CanvasRenderingContext2D).textAlign).toBe("right");
    expect(r.calls.filter(call => call[0] === "fillText").map(call => call[2])).toEqual([254, 254]);
    expect(r.count("fillRect")).toBe(4);
  });

  it("F: GPU 제목 배경 = 상자에 24% 둥근 판 + 0.45em·0.7em 여백(편집·읽기 headTextStyle 과 같은 값), 없으면 판 없음(Jay 12-01)", () => {
    const item = buildBoardItem({ id: "h", kind: "head", x: 0, y: 0, text: "제목", fontSize: 40, bg: "#ff0000" } as SceneCard, box("h"), ctx())!;
    expect(item).toMatchObject({ bg: "#ff0000" });
    const r = recorder(); drawBoardItem(r.g, item, () => null);
    expect(r.count("fill")).toBe(1);
    expect(r.calls.filter(call => call[0] === "fillText").map(call => [call[2], call[3]])).toEqual([[28, 58]]); // 40×0.7, 40×0.45 + 40
    const plain = buildBoardItem({ id: "h", kind: "head", x: 0, y: 0, text: "제목", fontSize: 40, bg: "red" } as SceneCard, box("h"), ctx())!;
    const p = recorder(); drawBoardItem(p.g, plain, () => null);
    expect(p.count("fill")).toBe(0); // #rrggbb 가 아니면 배경 없음
    expect(p.calls.filter(call => call[0] === "fillText").map(call => [call[2], call[3]])).toEqual([[6, 42]]);
  });

  it("실패는 상태 글(실패 숨김이면 흐리게), 생성 중·빈 카드는 로고 주소를 쓴다", () => {
    const fail = buildBoardItem(card({ genId: "x" }), box("g"), ctx({ genData: { x: gen("x", { status: "failed" }) } as never, hideFailed: true }))!;
    const r = recorder();
    drawBoardItem(r.g, fail, () => null);
    expect(r.calls).toContainEqual(["alpha", 0.12]);
    expect(r.texts().length).toBe(1);
    expect(boardItemSources(buildBoardItem(card(), box("g"), ctx())!)).toEqual(["/logo.svg"]);
  });
});

it("GPU 텍스트 @ 번호와 접힌 대표는 missing을 건너뛴다", () => {
  const cards = [{ id: "g", kind: "generation", genId: "a", genIds: ["a","b","c"] },
    { id: "l", kind: "list", listSplit: ["g"] }, { id: "t", kind: "text", text: "@image1 @video1" }] as SceneCard[];
  const data = { b: gen("b"), c: gen("c", { assets: [{ type: "video", file_path: "/media/c.mp4" }] }) };
  const context = ctx({ cardsById: new Map(cards.map(c => [c.id,c])), genMissing: id => id === "a", genData: data as never,
    resolvedEdges: [{ from: "g", to: "l" }, { from: "l", to: "t" }] });
  expect(buildBoardItem(cards[2], box(), context)).toMatchObject({ thumbs: { "@image1": thumbOf(data.b as never, 128), "@video1": thumbOf(data.c as never, 128) } });
  expect(buildBoardItem(cards[1], box(), { ...context, genMissing: id => id !== "b" })).toMatchObject({ rows: [{ split: "none", src: thumbOf(data.b as never, 128) }] });
});

it("원격 영상 원본과 같은 저장 thumb만 무시하고 별도 포스터와 로컬 영상, 이미지는 표시한다", () => {
  const fp = "https://fixture.invalid/movie.mp4";
  expect(displayRefThumb({ type: "video", file_path: fp, thumb: fp })).toBeUndefined();
  expect(displayRefThumb({ type: "video", file_path: fp, thumb: "/media/poster.jpg" })).toContain("poster");
  expect(displayRefThumb({ type: "video", file_path: "/media/local.mp4" })).toContain("local");
  expect(displayRefThumb({ type: "image", file_path: "https://fixture.invalid/pic.png" })).toContain("pic");
});
