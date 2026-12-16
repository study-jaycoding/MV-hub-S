// @vitest-environment jsdom
// 어셋 [그래프] 보기(설계 docs/status/에셋그래프_2026-11-25.md) — 자료·배치·기억의 순수 계산과, 실제 부품을 그려 조작해 본다.
import { Profiler, act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AssetMeta, AssetNode } from "../src/types";

vi.mock("../src/api", () => ({ api: new Proxy({
  assetThumbUrl: (_project: string, path: string) => `/thumbs/${path}`,
  revealAsset: vi.fn(() => Promise.resolve()), // 원본 위치 열기 — 누가 불렸나 본다
}, { get: (target, name: string) => target[name as keyof typeof target] ?? (() => new Promise(() => {})) }) }));
// 다시 그리기·다시 배치 횟수를 센다(화면 이동·태그 저장이 400장을 다시 그리던 것 — 실측 11-25)
const thumbRenders = vi.hoisted(() => ({ n: 0 }));
vi.mock("../src/components/MediaThumbnail", () => ({ MediaThumbnail: () => { thumbRenders.n++; return null; } }));
vi.mock("../src/components/assets/graph/assetGraphLayout", async (importOriginal) => {
  const original = await importOriginal<typeof import("../src/components/assets/graph/assetGraphLayout")>();
  return { ...original, layoutGraph: vi.fn(original.layoutGraph) };
});

import { api } from "../src/api";
import { AssetGraphView, type AssetGraphViewProps } from "../src/components/assets/graph/AssetGraphView";
import { ViewControls } from "../src/components/common/ViewControls";
import { NONE_ANCHOR_ID, graphCards, keywordModel, keywordParts, litFrom, tagModel, groupModel } from "../src/components/assets/graph/assetGraphModel";
import { layoutGraph } from "../src/components/assets/graph/assetGraphLayout";
import { DEFAULT_GRAPH_SETTINGS, GRAPH_PLACES_MAX, parseGraphSettings, readGraphPlace, writeGraphPlace } from "../src/components/assets/graph/assetGraphStore";
import { makeStore } from "../src/lib/storage";
import { usePageSelectAllGuard } from "../src/lib/keyGate";
import type { AssetFolderGroup } from "../src/components/assets/assetFolderGroups";

function PageSelectAllGuard() { usePageSelectAllGuard(); return null; }

const file = (path: string): AssetNode => ({ name: path.split("/").pop()!, path, type: "image" });
const group = (path: string, files: AssetNode[]): AssetFolderGroup => ({
  folder: { name: path.split("/").pop()!, path, type: "dir" }, files, category: "CH", folderCount: 0,
  imageCount: files.length, videoCount: 0, audioCount: 0, children: [],
});
const meta = (tags: string[]): AssetMeta => ({ is_source: false, source_name: null, tags, comment: null, color: null, comment_count: 0, has_unread: false });

// 매튜 폴더 안 — 바디 3장·표정 2장·mtw 2장·혼자인 것 1장
const matthew = ["매튜_바디(모자O).png", "매튜_바디(모자X).png", "폴_바디.png", "매튜_표정.png", "매튜_표정(눈감음).png",
  "mtw_aa_001.png", "mtw_aa_002.png", "e090_집크기.png"].map((name) => file(`assets/CH/매튜/${name}`));

describe("자료", () => {
  it("그룹은 보이는 카드만 세고 한 이음과 그룹 없음 점을 만들며 태그와 같은 배치를 쓴다", () => {
    const cards = graphCards(false, [], [], [file("a"), file("b"), file("c")]);
    const groups = [{ id: "a", name: "주인공", color: "#abcdef" }, { id: "hidden", name: "숨음", color: "#112233" }];
    const model = groupModel(cards, groups, { a: "a", b: "a", gone: "hidden" });
    // 빈 그룹(카드 0장)도 알약으로 둔다 — 끌어 넣는 자리(Jay 12-04 ⑯-2)
    expect(model.anchors).toEqual([{ id: "grp:a", kind: "group", label: "주인공", color: "#abcdef", count: 2 },
      { id: "grp:hidden", kind: "group", label: "숨음", color: "#112233", count: 0 },
      { id: NONE_ANCHOR_ID, kind: "none", label: "그룹 없음", color: "#8a8f9a", count: 1 }]);
    expect(model.links).toEqual([{ card: "a", anchor: "grp:a", primary: true }, { card: "b", anchor: "grp:a", primary: true },
      { card: "c", anchor: NONE_ANCHOR_ID, primary: true }]);
    const opts = { card: { w: 170, h: 100 }, center: { w: 70, h: 34 }, anchor: () => ({ w: 100, h: 36 }),
      aspect: 1.45, forces: { center: .5, repel: 10, linkStrength: 1, linkDistance: 250 } };
    expect(layoutGraph(model, "group", opts)).toEqual(layoutGraph(model, "tag", opts));
    expect(layoutGraph(model, "group", opts).boxes.map(box => box.anchor).sort()).toEqual([NONE_ANCHOR_ID, "grp:a"].sort());
    expect(parseGraphSettings({ groupBy: "group" }).groupBy).toBe("group");
    expect(groupModel(cards).anchors[0].count).toBe(3);
    // 모든 카드가 그룹에 있어도 '그룹 없음'(0장)은 빼기 자리로 남는다
    expect(groupModel(cards, groups, { a: "a", b: "a", c: "a" }).anchors.at(-1)).toEqual({ id: NONE_ANCHOR_ID, kind: "none", label: "그룹 없음", color: "#8a8f9a", count: 0 });
  });
  it("파일 이름 조각 — 확장자·숫자만·지금 폴더 이름을 뺀다", () => {
    expect(keywordParts("매튜_바디(모자O_e060).png", new Set(["매튜"]))).toEqual(["바디", "모자O", "e060"]);
    expect(keywordParts("mtw_aa_001.png", new Set())).toEqual(["mtw", "aa"]);
  });

  it("키워드 = 두 카드 이상이 함께 쓰는 것 중 많이 쓰인 순 N개, 이어진 데 없는 카드는 '없음' 하나에", () => {
    const cards = graphCards(false, [], [], matthew);
    const top2 = keywordModel(cards, ["assets", "CH", "매튜"], 2);
    // 같은 2장(표정·aa·mtw)은 한국어 이름순 — 한글이 먼저
    expect(top2.anchors.filter((a) => a.kind === "keyword").map((a) => [a.label, a.count])).toEqual([["바디", 3], ["표정", 2]]);
    const none = top2.anchors.find((a) => a.id === NONE_ANCHOR_ID)!;
    expect(none.count).toBe(3); // mtw 2장(3위 밖)·e090 1장
    expect(keywordModel(cards, ["assets", "CH", "매튜"], 0).anchors.some((a) => a.label === "표정")).toBe(true); // 0 = 전부
    expect(keywordModel(cards, ["매튜"], 6).anchors.some((a) => a.label === "매튜")).toBe(false); // 폴더 이름은 키워드가 아니다
  });

  it("폴더 카드의 키워드 = 안 파일 이름 조각(폴더 자기 이름 제외) · 태그 = 폴더 경로에 단 태그", () => {
    const cards = graphCards(true, [group("assets/CH/매튜", matthew.slice(0, 2)), group("assets/CH/미아", [file("assets/CH/미아/미아_바디.png")])], [file("assets/CH/x_바디.png")], []);
    expect(cards.map((c) => c.kind)).toEqual(["folder", "folder", "file"]);
    const kw = keywordModel(cards, ["assets", "CH"], 6);
    expect(kw.anchors.find((a) => a.label === "바디")?.count).toBe(3);
    const tags = tagModel(cards, { "assets/CH/매튜": meta(["주인공", "조연"]), "assets/CH/미아": meta(["주인공"]) });
    expect(tags.anchors.map((a) => a.label)).toEqual(["#주인공", "#조연", "태그 없음"]);
    const primary = tags.links.filter((l) => l.card === "assets/CH/매튜" && l.primary).map((l) => l.anchor);
    expect(primary).toEqual(["tag:주인공"]); // 카드가 많은 태그가 주 태그
  });

  it("깊이 = 폴더 안 몇 단계까지 키워드를 볼지 — 1 = 보이는 카드 이름만, 2 = 폴더 바로 안 파일, 3 = 그 안 폴더의 파일(Jay 11-26)", () => {
    const cards = graphCards(true, [
      group("assets/CH/매튜_바디", [file("assets/CH/매튜_바디/a_표정.png"), file("assets/CH/매튜_바디/깊은/b_다리.png")]),
      group("assets/CH/매튜_얼굴", [file("assets/CH/매튜_얼굴/c_표정.png"), file("assets/CH/매튜_얼굴/깊은/d_다리.png")]),
    ], [], []);
    const labels = (depth: number) => keywordModel(cards, ["assets", "CH"], 0, true, depth).anchors.filter((a) => a.kind === "keyword").map((a) => a.label).sort();
    expect(labels(1)).toEqual(["매튜"]); // 들어가야 보이는 '표정'은 아직 없다 — 보이는 폴더 이름끼리 겹치는 말만
    expect(labels(2)).toEqual(["표정"]); // 폴더 바로 안 파일까지(폴더 자기 이름은 전처럼 뺀다)
    expect(labels(3)).toEqual(["다리", "표정"]); // 그 안 폴더의 파일까지
  });

  it("고른 점에서 깊이만큼 — 1 = 바로 이어진 카드, 2 = 그 카드들이 쓰는 다른 점의 카드까지", () => {
    // a·b 가 바디, b·c 가 표정 — b 가 다리
    const cards = graphCards(false, [], [], ["a_바디.png", "b_바디_표정.png", "c_표정.png"].map((name) => file(`x/${name}`)));
    const model = keywordModel(cards, ["x"], 0);
    const one = litFrom(model, "kw:바디", 1)!;
    expect([...one].filter((id) => id.startsWith("x/")).sort()).toEqual(["x/a_바디.png", "x/b_바디_표정.png"]);
    const two = litFrom(model, "kw:바디", 2)!;
    expect(two.has("kw:표정") && two.has("x/c_표정.png")).toBe(true); // b 를 거쳐 표정까지
    expect(litFrom(model, null, 1)).toBeNull();
    expect(litFrom(model, "kw:없는것", 1)).toBeNull();
  });
});

describe("배치", () => {
  const opts = { card: { w: 170, h: 98 }, center: { w: 90, h: 34 }, aspect: 1.45, forces: { center: 0.5, repel: 10, linkStrength: 1, linkDistance: 250 },
    anchor: () => ({ w: 80, h: 30 }) };
  it("결정적 — 같은 자료·값이면 늘 같은 자리(다시 열 때 같은 모양)", () => {
    const model = keywordModel(graphCards(false, [], [], matthew), ["매튜"], 6);
    const a = layoutGraph(model, "keyword", opts), b = layoutGraph(model, "keyword", opts);
    expect([...a.cards]).toEqual([...b.cards]);
    expect([...a.anchors]).toEqual([...b.anchors]);
    for (const p of a.cards.values()) { expect(Number.isFinite(p.x)).toBe(true); expect(Number.isFinite(p.y)).toBe(true); }
  });
  it("옮긴 카드는 그 자리에 고정 · 태그 묶기는 묶음 상자를 낸다", () => {
    const cards = graphCards(false, [], [], matthew);
    const pinned = layoutGraph(keywordModel(cards, ["매튜"], 6), "keyword", { ...opts, pins: { [matthew[0].path]: { x: 1234, y: -567 } } });
    expect(pinned.cards.get(matthew[0].path)).toEqual({ x: 1234, y: -567 });
    const tagged = layoutGraph(tagModel(cards, { [matthew[0].path]: meta(["A"]), [matthew[1].path]: meta(["A"]) }), "tag", opts);
    expect(tagged.boxes.map((b) => b.anchor).sort()).toEqual([NONE_ANCHOR_ID, "tag:A"].sort());
  });
  it("장력 막대가 배치를 실제로 바꾼다 — 반발력↑ 넓게 · 링크 장력↓ 퍼짐 · 링크 거리↑ 멀리(실측 11-26 — 전에는 거의 안 바뀌거나 거꾸로였다)", () => {
    const names = [...Array.from({ length: 12 }, (_, i) => `mtw_aa_${i}.png`), ...Array.from({ length: 12 }, (_, i) => `mtw_ab_${i}.png`),
      ...Array.from({ length: 60 }, (_, i) => `${i}.png`)];
    const model = keywordModel(graphCards(false, [], [], names.map((name) => file(`m/${name}`))), ["m"], 6);
    const run = (patch: Partial<typeof opts.forces>) => layoutGraph(model, "keyword", { ...opts, forces: { ...opts.forces, ...patch } });
    const width = (out: ReturnType<typeof run>) => { const xs = [...out.cards.values()].map((p) => p.x); return Math.max(...xs) - Math.min(...xs); };
    const toHome = (out: ReturnType<typeof run>) => {
      const home = new Map(model.links.filter((l) => l.primary).map((l) => [l.card, l.anchor]));
      const d = [...out.cards].map(([id, p]) => { const a = out.anchors.get(home.get(id)!)!; return Math.hypot(p.x - a.x, p.y - a.y); });
      return d.reduce((s, v) => s + v, 0) / d.length;
    };
    expect(width(run({ repel: 20 }))).toBeGreaterThan(width(run({ repel: 0 })) * 1.05);
    expect(toHome(run({ linkStrength: 0 }))).toBeGreaterThan(toHome(run({ linkStrength: 1 })) * 1.05);
    expect(toHome(run({ linkDistance: 500 }))).toBeGreaterThan(toHome(run({ linkDistance: 250 })) * 1.05);
    // 점 원도 네 막대 모두에 반응한다(Jay 11-26 B안) — 기본 대비 넓게/좁게, 원 모양(각 점의 방향)은 그대로
    const ring = (out: ReturnType<typeof run>) => [...out.anchors.values()].map((p) => Math.hypot(p.x, p.y));
    const base = run({}), angle = (p: { x: number; y: number }) => Math.atan2(p.y, p.x);
    for (const [patch, wider] of [[{ repel: 20 }, true], [{ repel: 0 }, false], [{ linkDistance: 500 }, true], [{ linkDistance: 30 }, false], [{ linkStrength: 0 }, true]] as const) {
      const out = run(patch);
      ring(out).forEach((r, i) => (wider ? expect(r).toBeGreaterThan(ring(base)[i] * 1.1) : expect(r).toBeLessThan(ring(base)[i] * 0.9)));
      [...out.anchors].forEach(([id, p]) => expect(angle(p)).toBeCloseTo(angle(base.anchors.get(id)!), 6));
    }
  });
  it("옮긴 점·카드도 장력을 따라간다 — 점 = 적힌 자리 × 원 배율, 카드 = 적힌 자리 + 제 점이 움직인 만큼(Jay 11-26)", () => {
    const model = keywordModel(graphCards(false, [], [], matthew), ["매튜"], 6);
    const homeOf = new Map(model.links.filter((l) => l.primary).map((l) => [l.card, l.anchor]));
    const cardId = matthew[0].path, anchorId = homeOf.get(cardId)!;
    const pinned = { anchorPins: { [anchorId]: { x: 300, y: -200 } }, pins: { [cardId]: { x: 500, y: -260 } } };
    const run = (patch: Partial<typeof opts.forces>) => layoutGraph(model, "keyword", { ...opts, ...pinned, forces: { ...opts.forces, ...patch } });
    const base = run({}), wide = run({ repel: 20 });
    expect(base.frame!.scale).toBeCloseTo(1, 6);
    expect(base.anchors.get(anchorId)).toEqual({ x: 300, y: -200 }); // 기본값에서는 적힌 자리 그대로
    expect(base.cards.get(cardId)).toEqual({ x: 500, y: -260 });
    const s = wide.frame!.scale, a = wide.anchors.get(anchorId)!;
    expect(s).toBeGreaterThan(1.1);
    expect([a.x, a.y]).toEqual([300 * s, -200 * s]);
    const c = wide.cards.get(cardId)!;
    expect(c.x).toBeCloseTo(500 + a.x - 300, 6); // 제 점과 같은 만큼
    expect(c.y).toBeCloseTo(-260 + a.y + 200, 6);
  });

  it("붙잡기(hold) = 그 카드·점은 보이던 자리 그대로, 나머지만 빈 곳에 — 붙잡은 점의 기본값 자리는 보이던 자리 ÷ 원 배율(새 레퍼런스, Jay 11-26)", () => {
    const model = keywordModel(graphCards(false, [], [], matthew), ["매튜"], 6);
    const wide = { ...opts, forces: { ...opts.forces, repel: 20 } };
    const first = layoutGraph(keywordModel(graphCards(false, [], [], matthew.slice(0, 5)), ["매튜"], 6), "keyword", wide);
    const hold = { cards: Object.fromEntries(first.cards), anchors: Object.fromEntries(first.anchors) };
    const out = layoutGraph(model, "keyword", { ...wide, hold });
    for (const [id, p] of first.cards) expect(out.cards.get(id)).toEqual(p); // 원래 카드 그대로
    for (const [id, p] of first.anchors) if (out.anchors.has(id)) expect(out.anchors.get(id)).toEqual(p); // 원래 점 그대로
    const s = out.frame!.scale;
    for (const [id, p] of first.anchors) if (out.frame!.anchors.has(id)) {
      expect(out.frame!.anchors.get(id)!.x).toBeCloseTo(p.x / s, 6);
      expect(out.frame!.anchors.get(id)!.y).toBeCloseTo(p.y / s, 6);
    }
    const cards = [...out.cards.values()]; // 새 카드도 다른 카드와 안 겹친다
    expect(cards.flatMap((p, i) => cards.slice(i + 1).filter((q) => Math.abs(p.x - q.x) < 170 && Math.abs(p.y - q.y) < 98))).toHaveLength(0);
  });

  it("장력 끔(still) = 힘 계산 없이 처음 자리 + 겹침 풀기만 — 막대 값과 상관없고 카드끼리 안 겹친다(Jay 11-26)", () => {
    const names = Array.from({ length: 40 }, (_, i) => `${i % 3 ? "mtw_aa" : "mtw_ab"}_${i}.png`);
    const model = keywordModel(graphCards(false, [], [], names.map((name) => file(`m/${name}`))), ["m"], 6);
    const still = (patch: Partial<typeof opts.forces>) => layoutGraph(model, "keyword", { ...opts, forces: { ...opts.forces, ...patch }, still: true });
    expect([...still({ repel: 0, linkDistance: 30 }).cards]).toEqual([...still({ repel: 20, linkDistance: 500 }).cards]);
    const cards = [...still({}).cards.values()];
    const hits = cards.flatMap((p, i) => cards.slice(i + 1).filter((q) => Math.abs(p.x - q.x) < 170 && Math.abs(p.y - q.y) < 98));
    expect(hits.length).toBe(0);
    expect([...still({}).cards]).not.toEqual([...layoutGraph(model, "keyword", opts).cards]); // 켠 배치와는 다르다
  });
  it("옮긴 점은 그 자리에 고정되고, 그 점의 카드가 따라간다", () => {
    const model = tagModel(graphCards(false, [], [], matthew), { [matthew[0].path]: meta(["A"]), [matthew[1].path]: meta(["A"]) });
    const before = layoutGraph(model, "tag", opts);
    const at = { x: before.anchors.get("tag:A")!.x + 3000, y: before.anchors.get("tag:A")!.y + 2000 };
    const after = layoutGraph(model, "tag", { ...opts, anchorPins: { "tag:A": at } });
    expect(after.anchors.get("tag:A")).toEqual(at);
    for (const path of [matthew[0].path, matthew[1].path]) { // 따라간 카드는 원래 자리보다 새 점에 훨씬 가깝다
      const p = after.cards.get(path)!, old = before.cards.get(path)!;
      expect(Math.hypot(p.x - at.x, p.y - at.y)).toBeLessThan(Math.hypot(old.x - at.x, old.y - at.y) / 3);
    }
    expect(after.anchors.get(NONE_ANCHOR_ID)).toEqual(before.anchors.get(NONE_ANCHOR_ID)); // 다른 점은 그대로
  });
  it("카드끼리·점끼리 겹치지 않는다 — 주인 카드 없는 키워드(aa·ab)도 한 자리에 몰리지 않고, 한 묶음 200장도 풀린다(실측 11-25)", () => {
    // aa·ab 는 mtw 쪽이 주인이라 자기 카드가 0 — 전에는 두 점이 한 자리에 겹쳤다. 숫자만 다른 이름 200장은 전부 '키워드 없음' 한 묶음.
    const names = [...Array.from({ length: 10 }, (_, i) => `mtw_aa_${i}.png`), ...Array.from({ length: 10 }, (_, i) => `mtw_ab_${i}.png`),
      ...Array.from({ length: 200 }, (_, i) => `${i}.png`)];
    const model = keywordModel(graphCards(false, [], [], names.map((name) => file(`m/${name}`))), ["m"], 6);
    const out = layoutGraph(model, "keyword", opts);
    const cards = [...out.cards.values()];
    const hits = cards.flatMap((p, i) => cards.slice(i + 1).filter((q) => Math.abs(p.x - q.x) < 170 && Math.abs(p.y - q.y) < 98));
    expect(hits.length).toBe(0);
    const [aa, ab] = [out.anchors.get("kw:aa")!, out.anchors.get("kw:ab")!];
    expect(Math.abs(aa.x - ab.x) >= 80 || Math.abs(aa.y - ab.y) >= 30).toBe(true);
  });
});

describe("기억", () => {
  beforeEach(() => localStorage.clear());
  it("깨진 값은 기본값·제 범위로", () => {
    expect(parseGraphSettings("garbage")).toEqual(DEFAULT_GRAPH_SETTINGS);
    const s = parseGraphSettings({ keywordCount: 999, depth: 9, groupBy: "x", repel: -5, sections: { force: false } });
    expect([s.keywordCount, s.depth, s.groupBy, s.repel, s.sections.force, s.sections.connect]).toEqual([40, 3, "keyword", 0, false, true]);
    expect([s.stcOn, parseGraphSettings({ stcOn: "off" }).stcOn, parseGraphSettings({ stcOn: false }).stcOn]).toEqual([true, true, false]); // S·T·C 표시 기본 켬(11-27)
  });
  it("자리마다 적고 읽는다 · 오래된 자리부터 버린다 · 빈 상태는 지운다", () => {
    const store = makeStore("t.");
    const state = { selected: ["kw:바디", "kw:표정"], view: { x: 1, y: 2, z: 0.5 }, pins: { p: { x: 3, y: 4 } }, anchors: { "keyword|kw:바디": { x: 5, y: 6 } }, picked: ["c1", "c2"] };
    writeGraphPlace(store, "a", state);
    expect(readGraphPlace(store, "a")).toEqual(state); // 고른 카드도(누른 차례 그대로)
    expect(readGraphPlace(store, "none")).toEqual({ selected: [], view: null, pins: {}, anchors: {}, picked: [] });
    store.setJSON("graph.places", { old: { selected: "kw:바디" } }); // 고른 점이 하나라 글자로 적던 옛 모양도 읽는다
    expect(readGraphPlace(store, "old").selected).toEqual(["kw:바디"]);
    writeGraphPlace(store, "a", state);
    for (let index = 0; index < GRAPH_PLACES_MAX + 5; index++) writeGraphPlace(store, `p${index}`, { selected: ["x"], view: null, pins: {}, anchors: {} });
    expect(readGraphPlace(store, "a").selected).toEqual([]);
    writeGraphPlace(store, "p300", { selected: [], view: null, pins: {}, anchors: {} });
    expect(readGraphPlace(store, "p300").selected).toEqual([]);
  });
  it("모음 그래프 400장 + 전체 그래프 400장의 옮긴 자리를 한 자리에 함께 남긴다(그래프가 모음/전체를 따름 — Codex 리뷰 11-26)", () => {
    const store = makeStore("t.");
    const pins: Record<string, { x: number; y: number }> = {};
    for (let index = 0; index < 400; index++) pins[`assets/F${index}`] = { x: index, y: 0 }; // 모음 — 폴더 카드
    for (let index = 0; index < 400; index++) pins[`assets/F${index}/a.png`] = { x: index, y: 1 }; // 전체 — 파일 카드
    writeGraphPlace(store, "mix", { selected: [], view: null, pins, anchors: {} });
    const back = readGraphPlace(store, "mix").pins;
    expect(Object.keys(back)).toHaveLength(800);
    expect(back["assets/F0"]).toEqual({ x: 0, y: 0 }); // 먼저 적힌 폴더 자리도 남는다
  });
});

describe("그래프 화면", () => {
  let host: HTMLDivElement, root: Root;
  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
    vi.stubGlobal("IntersectionObserver", class { observe() {} unobserve() {} disconnect() {} });
    Object.defineProperty(HTMLElement.prototype, "clientWidth", { configurable: true, get: () => 1200 });
    Object.defineProperty(HTMLElement.prototype, "clientHeight", { configurable: true, get: () => 800 });
    localStorage.clear();
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
  });
  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
    delete (HTMLElement.prototype as { clientWidth?: number }).clientWidth;
    delete (HTMLElement.prototype as { clientHeight?: number }).clientHeight;
  });

  const render = (patch: Partial<AssetGraphViewProps> = {}) => {
    const props: AssetGraphViewProps = {
      project: "P", place: "place-1", store: makeStore("ch.assets."), centerLabel: "매튜", dirSegments: ["assets", "CH", "매튜"],
      cards: graphCards(false, [], [], matthew), meta: {}, scale: 1, fit: "cover", tagResetSignal: 0,
      onEnter: vi.fn(), onPreview: vi.fn(), onSetTags: vi.fn(), onAddTags: vi.fn(), onRemoveTags: vi.fn(), ...patch,
    };
    act(() => root.render(<AssetGraphView {...props} />));
    return props;
  };
  const press = (el: Element, type: string, init: MouseEventInit = {}) => act(() => {
    el.dispatchEvent(new MouseEvent(type, { bubbles: true, button: 0, clientX: 10, clientY: 10, ...init }));
  });
  const click = (el: Element, init: MouseEventInit = {}) => { press(el, "pointerdown", init); press(el, "pointerup", init); };
  // 키는 초점 받은 곳으로 간다 — 그래프를 누르면 초점이 그래프 판으로 온다
  const key = (name: string) => act(() => {
    (document.activeElement ?? document.body).dispatchEvent(new KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true }));
  });

  it("카드 모양 노드와 키워드 점·수를 그린다", () => {
    render();
    expect(host.querySelectorAll("[data-graph-card]").length).toBe(matthew.length);
    const kw = host.querySelector('[data-graph-anchor="kw:바디"]')!;
    expect(kw.textContent).toContain("3");
    expect(host.querySelector(".agv-stat")?.textContent).toContain("8");
  });

  // 카드 모양(Jay 12-09 — 보기 창 Layout Square · Masonry · Wide). 칸 = 배치가 쓰는 크기(폭 170), 카드는 칸 가운데에 제 모양으로
  it("카드 모양 — Wide 는 지금 그대로 · Square 는 파일 카드 정사각(폴더 카드는 16:9 로 칸 가운데) · Masonry 는 썸네일이 뜨면 그림 비율대로", () => {
    const folderPath = "assets/CH/매튜", loose = "assets/CH/가로_바디.png";
    const cards = graphCards(true, [group(folderPath, matthew.slice(0, 2))], [file(loose)], []);
    const el = (id: string) => host.querySelector<HTMLElement>(`[data-graph-card="${id}"]`)!;
    const cover = (id: string) => el(id).querySelector<HTMLElement>(".ep-cover")!;

    render({ cards });
    for (const id of [folderPath, loose]) {
      expect(el(id).style.width).toBe("170px");
      expect(el(id).style.marginTop).toBe(""); // 지금 모양 그대로
      expect(cover(id).style.aspectRatio).toBe("");
    }

    render({ cards, cardShape: "square" });
    expect(cover(loose).style.aspectRatio).toBe("1");
    expect(el(loose).style.marginTop).toBe(""); // 정사각 카드 = 칸 그대로
    expect(cover(folderPath).style.aspectRatio).toBe(""); // 폴더 카드는 16:9
    expect(el(folderPath).style.marginTop).toBe(`${(170 - (Math.round(170 * 9 / 16) + 2)) / 2}px`);

    render({ cards, cardShape: "masonry" });
    expect(cover(loose).style.aspectRatio).toBe("1"); // 아직 비율을 모른다 — 정사각
    const img = document.createElement("img");
    Object.defineProperty(img, "naturalWidth", { value: 200 });
    Object.defineProperty(img, "naturalHeight", { value: 100 });
    cover(loose).appendChild(img);
    act(() => { img.dispatchEvent(new Event("load")); });
    expect(cover(loose).style.aspectRatio).toBe("2");
    expect(el(loose).style.width).toBe("170px");
    expect(el(loose).style.marginTop).toBe(`${(170 - Math.round(168 / 2 + 2)) / 2}px`); // 가로 그림 = 칸 가운데로 낮아진다
    expect(cover(folderPath).style.aspectRatio).toBe("");
    // 그림은 늘 전체(contain) — Fill 이 잠겨 있어 cover 면 4:1 넘는 그림이 잘렸다(Codex 12-09 ①). 폴더 카드는 아니다
    expect(el(loose).classList.contains("agv-whole")).toBe(true);
    expect(el(folderPath).classList.contains("agv-whole")).toBe(false);
    // 아주 좁은 그림(1:4)도 틀은 S·T·C 단추 셋이 들어가는 폭(104)까지만 — 나머지는 틀 안에 전체로(Codex 12-09 ③)
    const tall = "assets/CH/세로_바디.png";
    render({ cards: graphCards(true, [group(folderPath, matthew.slice(0, 2))], [file(loose), file(tall)], []), cardShape: "masonry" });
    const narrow = document.createElement("img");
    Object.defineProperty(narrow, "naturalWidth", { value: 100 });
    Object.defineProperty(narrow, "naturalHeight", { value: 400 });
    cover(tall).appendChild(narrow);
    act(() => { narrow.dispatchEvent(new Event("load")); });
    expect(el(tall).style.width).toBe("104px");
    expect(el(tall).style.marginLeft).toBe(`${(170 - 104) / 2}px`);
    expect(el(tall).style.marginTop).toBe("0px");
  });

  it("사각 선택은 칸이 아니라 보이는 카드 틀로 — Masonry 가로 그림 칸의 빈 위쪽을 끌면 안 골라지고 카드 위를 끌면 골라진다(Codex 12-09 ②)", () => {
    const loose = "assets/CH/가로_바디.png";
    render({ cards: graphCards(false, [], [], [file(loose)]), cardShape: "masonry" });
    const el = host.querySelector<HTMLElement>(`[data-graph-card="${loose}"]`)!;
    const img = document.createElement("img");
    Object.defineProperty(img, "naturalWidth", { value: 200 });
    Object.defineProperty(img, "naturalHeight", { value: 100 });
    el.querySelector(".ep-cover")!.appendChild(img);
    act(() => { img.dispatchEvent(new Event("load")); });
    expect(el.style.marginTop).toBe("42px"); // 칸 170 · 틀 86
    const [fx, fy, fz] = /translate\(([-\d.e]+)px, ([-\d.e]+)px\) scale\(([-\d.e]+)\)/.exec(host.querySelector<HTMLElement>(".agv-world")!.style.transform)!.slice(1).map(Number);
    const cx = fx + (parseFloat(el.style.left) + 85) * fz, top = fy + parseFloat(el.style.top) * fz;
    const drag = (y0: number, y1: number) => {
      const board = host.querySelector(".agv")!;
      press(board, "pointerdown", { clientX: cx - 8, clientY: top + y0 * fz });
      press(board, "pointermove", { clientX: cx + 8, clientY: top + y1 * fz });
      press(board, "pointerup", { clientX: cx + 8, clientY: top + y1 * fz });
    };
    drag(4, 30); // 칸 위쪽 빈 띠 — 틀은 42 아래부터
    expect(el.classList.contains("sel")).toBe(false);
    drag(60, 80);
    expect(el.classList.contains("sel")).toBe(true);
  });

  it("그래프 보기 창 — Layout = Square · Masonry · Wide(List 자리), Split by date 없음, Masonry 면 Fill 잠김", () => {
    const onGraphLayout = vi.fn();
    const show = (graphLayout: "square" | "masonry" | "wide") => act(() => root.render(
      <ViewControls fitContain={false} onToggleFit={vi.fn()} scale={1} onScale={vi.fn()} scaleMin={0.7} scaleMax={1.7} sizeTitle="크기"
        layout="grid" groupByDate={false} onSelectLayout={vi.fn()} onToggleGroupByDate={vi.fn()} viewMenu graphLayout={graphLayout} onGraphLayout={onGraphLayout} />));
    const items = () => [...host.querySelectorAll<HTMLButtonElement>(".vp-pop .vp-item")];
    const item = (name: string) => items().find((b) => b.textContent === name)!;
    const tap = (b: Element) => act(() => { b.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
    show("wide");
    tap(host.querySelector(".vp-btn")!);
    expect(items().map((b) => b.textContent).slice(0, 3)).toEqual(["Square", "Masonry", "Wide"]);
    expect(item("Wide").getAttribute("aria-checked")).toBe("true"); // 처음 값 = 지금 모양
    expect(items().some((b) => b.textContent === "Split by date" || b.textContent === "List")).toBe(false);
    expect(item("Fill").disabled).toBe(false);
    tap(item("Square"));
    expect(onGraphLayout).toHaveBeenLastCalledWith("square");
    show("masonry");
    expect(item("Masonry").getAttribute("aria-checked")).toBe("true");
    expect(item("Fill").disabled).toBe(true);
  });

  it("키워드를 누르면 이어진 카드만 그대로·나머지 흐리게, 다시 누르면 풀린다 · 다시 열면 고른 것이 그대로", async () => {
    const props = render();
    const kw = host.querySelector('[data-graph-anchor="kw:바디"]')!;
    click(kw);
    const dim = host.querySelectorAll("[data-graph-card].dim").length;
    expect(dim).toBe(matthew.length - 3);
    expect(kw.classList.contains("sel")).toBe(true);
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 350)); }); // 기억은 조금 뒤에 적힌다
    act(() => root.unmount());
    root = createRoot(host);
    act(() => root.render(<AssetGraphView {...props} />));
    expect(host.querySelectorAll("[data-graph-card].dim").length).toBe(dim);
    expect(host.querySelector(".agv-restore")).not.toBeNull();
    click(host.querySelector('[data-graph-anchor="kw:바디"]')!);
    expect(host.querySelectorAll("[data-graph-card].dim").length).toBe(0);
  });

  it("키워드·태그 점도 Ctrl/Shift 로 여럿 고른다 — 이어진 카드를 합쳐 밝게, 다시 Ctrl = 빼기, 그냥 누르기 = 그것 하나(Jay 11-26)", () => {
    render();
    const kw = (id: string) => host.querySelector(`[data-graph-anchor="${id}"]`)!;
    const dim = () => host.querySelectorAll("[data-graph-card].dim").length;
    click(kw("kw:바디"));
    expect(dim()).toBe(matthew.length - 3);
    click(kw("kw:표정"), { ctrlKey: true });
    expect([kw("kw:바디").classList.contains("sel"), kw("kw:표정").classList.contains("sel")]).toEqual([true, true]);
    expect(dim()).toBe(matthew.length - 5); // 바디 3 + 표정 2
    click(kw("kw:바디"), { shiftKey: true }); // 빼기
    expect([kw("kw:바디").classList.contains("sel"), dim()]).toEqual([false, matthew.length - 2]);
    click(kw("kw:바디"), { ctrlKey: true });
    click(kw("kw:aa")); // 그냥 누르기 = 그것 하나
    expect([...host.querySelectorAll(".agv-kw.sel")].map((e) => (e as HTMLElement).dataset.graphAnchor)).toEqual(["kw:aa"]);
    click(kw("kw:바디"), { ctrlKey: true });
    key("Escape"); // Esc = 전부 풀기
    expect(host.querySelectorAll(".agv-kw.sel").length).toBe(0);
  });

  it("Esc 로 고른 점을 푼다", () => {
    render();
    click(host.querySelector('[data-graph-anchor="kw:바디"]')!);
    expect(document.activeElement?.classList.contains("agv")).toBe(true);
    key("Escape");
    expect(host.querySelectorAll("[data-graph-card].dim").length).toBe(0);
  });

  it("폴더 카드 두 번 클릭 = 들어가기 · 파일 카드 = 크게 보기", () => {
    const props = render({ cards: graphCards(true, [group("assets/CH/매튜", matthew)], [file("assets/CH/x.png")], []), dirSegments: ["assets", "CH"] });
    press(host.querySelector('[data-graph-card="assets/CH/매튜"]')!, "dblclick");
    expect(props.onEnter).toHaveBeenCalledWith("assets/CH/매튜");
    press(host.querySelector('[data-graph-card="assets/CH/x.png"]')!, "dblclick");
    expect(props.onPreview).toHaveBeenCalledWith(expect.objectContaining({ path: "assets/CH/x.png" }));
  });

  it("카드를 골라 # 를 누르면 태그 입력칸이 뜬다(고른 카드 수)", () => {
    render();
    click(host.querySelector(`[data-graph-card="${matthew[0].path}"]`)!);
    click(host.querySelector(`[data-graph-card="${matthew[1].path}"]`)!, { ctrlKey: true });
    key("#");
    expect(host.querySelector(".agv-tagpop .tag-editor")).not.toBeNull();
  });

  it("태그로 묶으면 태그 알약·묶음 상자가 그려진다", () => {
    localStorage.setItem("ch.assets.graph.settings", JSON.stringify({ ...DEFAULT_GRAPH_SETTINGS, groupBy: "tag" }));
    render({ meta: { [matthew[0].path]: meta(["주인공"]), [matthew[1].path]: meta(["주인공"]) } });
    expect(host.querySelector('[data-graph-anchor="tag:주인공"]')?.textContent).toContain("#주인공");
    expect(host.querySelectorAll(".agv-edges rect").length).toBe(2); // 주인공 + 태그 없음
    // 고른 카드는 태그 색 테두리 대신 고른 표시(.sel) — 글자 위 style 이 덮어 안 보였다(Jay 11-26). Ctrl 로 여러 장
    const card = (index: number) => host.querySelector<HTMLElement>(`[data-graph-card="${matthew[index].path}"]`)!;
    expect(card(0).style.boxShadow).not.toBe("");
    click(card(0));
    click(card(1), { ctrlKey: true });
    for (const index of [0, 1]) {
      expect(card(index).classList.contains("sel")).toBe(true);
      expect([card(index).style.boxShadow, card(index).style.borderColor]).toEqual(["", ""]);
    }
  });

  it("다시 열 때 태그가 늦게 와도 고른 태그가 그대로(실측 11-25 — 전에는 빈 태그로 한 번 그리며 고름을 지웠다)", async () => {
    localStorage.setItem("ch.assets.graph.settings", JSON.stringify({ ...DEFAULT_GRAPH_SETTINGS, groupBy: "tag" }));
    writeGraphPlace(makeStore("ch.assets."), "place-1", { selected: ["tag:주인공"], view: null, pins: {}, anchors: {} });
    const props = render({ meta: {} }); // 태그를 아직 못 읽음
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 350)); }); // 기억을 다시 적는 때를 지나도
    act(() => root.render(<AssetGraphView {...props} meta={{ [matthew[0].path]: meta(["주인공"]) }} />));
    expect(host.querySelector('[data-graph-anchor="tag:주인공"]')?.classList.contains("sel")).toBe(true);
    expect(host.querySelectorAll("[data-graph-card].dim").length).toBe(matthew.length - 1);
  });

  it("휠 확대로는 카드를 다시 그리지 않고, 키워드 묶기에서 태그만 바뀌면 배치를 다시 돌지 않는다(실측 11-25 — 400장에서 걸음마다 10ms·저장마다 50ms)", () => {
    const props = render();
    const world = () => host.querySelector(".agv-world")!.getAttribute("style");
    const before = world(), thumbs = thumbRenders.n, layouts = vi.mocked(layoutGraph).mock.calls.length;
    expect(thumbs).toBeGreaterThan(0);
    const listen = vi.spyOn(HTMLElement.prototype, "addEventListener");
    for (let step = 0; step < 2; step++) {
      act(() => { host.querySelector(".agv")!.dispatchEvent(new WheelEvent("wheel", { deltaY: -100, clientX: 300, clientY: 300, bubbles: true, cancelable: true })); });
    }
    expect(world()).not.toBe(before);
    expect(thumbRenders.n).toBe(thumbs);
    // 조절판 위 휠은 그래프를 키우지 않고 조절판 스크롤로 둔다(Codex 리뷰 11-26 — 창이 낮으면 조절판에 스크롤이 생긴다)
    const zoomed = world();
    const overPanel = new WheelEvent("wheel", { deltaY: 100, clientX: 300, clientY: 300, bubbles: true, cancelable: true });
    act(() => { host.querySelector(".agv-panel")!.dispatchEvent(overPanel); });
    expect(world()).toBe(zoomed);
    expect(overPanel.defaultPrevented).toBe(false);
    // 휠 리스너는 화면이 바뀌어도 다시 붙이지 않는다 — 떼고 붙일 때마다 크롬이 판 전체를 다시 칠했다
    expect(listen.mock.calls.filter(([type]) => type === "wheel")).toHaveLength(0);
    listen.mockRestore();
    // 태그를 저장하면 부모가 카드 목록을 새로 만든다 — 키워드 묶기에선 모양이 같으니 배치는 그대로
    act(() => root.render(<AssetGraphView {...props} cards={graphCards(false, [], [], matthew)} meta={{ [matthew[0].path]: meta(["주인공"]) }} />));
    expect(vi.mocked(layoutGraph).mock.calls.length).toBe(layouts);
  });

  it("줌 막대 = − 배율 + · 맞춤 · 지도(캔버스와 같음) — −/+ 는 판 가운데 기준 1.2배, 지도는 켜고 끔을 기억하고 누른 자리를 가운데로, 점 격자는 22px × 배율로 따라간다(Jay 12-02)", () => {
    render();
    const tap = (el: Element) => act(() => { el.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
    const btn = (label: string) => host.querySelector<HTMLButtonElement>(`.agv-zoombar button[aria-label="${label}"]`)!;
    const worldEl = () => host.querySelector<HTMLElement>(".agv-world")!;
    const cam = () => { const m = /translate\(([-\d.e]+)px, ([-\d.e]+)px\) scale\(([-\d.e]+)\)/.exec(worldEl().style.transform)!; return m.slice(1).map(Number); };
    const grid = () => host.querySelector<HTMLElement>(".agv-grid")!;
    // 판 가운데 = 왼쪽 도구 막대 자리(54px)와 조절판(258px)이 가린 오른쪽을 뺀 가운데 — 1200·800 판에서 (498, 400)
    const center = [54 + (1200 - 54 - 258) / 2, 400];
    const [x0, y0, z0] = cam();
    expect(host.querySelector(".agv-zoompct")!.textContent).toBe(`${Math.round(z0 * 100)}%`);
    expect(grid().style.backgroundSize).toBe(`${22 * z0}px ${22 * z0}px`);
    tap(btn("확대"));
    const [x1, y1, z1] = cam();
    expect(z1).toBeCloseTo(z0 * 1.2, 6);
    // 가운데 아래의 그림 자리는 그대로
    expect((center[0] - x1) / z1).toBeCloseTo((center[0] - x0) / z0, 6); expect((center[1] - y1) / z1).toBeCloseTo((center[1] - y0) / z0, 6);
    expect(grid().style.backgroundSize).toBe(`${22 * z1}px ${22 * z1}px`); // 점 간격도 같이
    expect(host.querySelector(".agv-zoompct")!.textContent).toBe(`${Math.round(z1 * 100)}%`);
    for (let i = 0; i < 30; i++) tap(btn("축소"));
    expect(cam()[2]).toBeCloseTo(0.12, 6); // 최소 배율에서 멈춘다
    tap(btn("화면에 맞추기")); expect(cam()).toEqual([x0, y0, z0]);
    // 지도 — 기본 끔, 켜면 막대와 한 덩어리(.open)로 열리고 이 브라우저에 기억
    expect(host.querySelector(".agv-map")).toBeNull(); expect(btn("지도 열기").getAttribute("aria-pressed")).toBe("false");
    tap(btn("지도 열기"));
    expect(host.querySelector(".agv-zoom")!.classList.contains("open")).toBe(true);
    expect(host.querySelectorAll(".agv-map-card")).toHaveLength(matthew.length);
    expect(host.querySelector(".agv-map-view")).not.toBeNull();
    // 캔버스 미니맵처럼(Jay 12-04) — 높이는 내용과 상관없이 130 고정, 칸은 테두리 안쪽(205-2 × 130-2) 안, 카드 ↔ 점 이음선
    expect(host.querySelector<HTMLElement>(".agv-map")!.style.height).toBe("130px");
    for (const el of host.querySelectorAll<HTMLElement>(".agv-map-card")) {
      expect(parseFloat(el.style.left)).toBeGreaterThanOrEqual(0); expect(parseFloat(el.style.top)).toBeGreaterThanOrEqual(0);
      expect(parseFloat(el.style.left) + parseFloat(el.style.width)).toBeLessThanOrEqual(203); expect(parseFloat(el.style.top) + parseFloat(el.style.height)).toBeLessThanOrEqual(128);
    }
    expect(host.querySelector(".agv-map-lines path")!.getAttribute("d")).toMatch(/^M[\d.-]+ [\d.-]+L/);
    expect(JSON.parse(localStorage.getItem("ch.assets.graph.settings")!).mapOpen).toBe(true);
    // 지도를 누르면 그 자리가 판 가운데로 — 지도 위 가운데 폴더(그림 자리 0,0)를 누르면 화면 이동 = 판 가운데
    const map = host.querySelector<HTMLElement>(".agv-map")!;
    map.getBoundingClientRect = () => ({ left: 900, top: 500, right: 1105, bottom: 640, width: 205, height: 140, x: 900, y: 500, toJSON: () => ({}) });
    const mark = host.querySelector<HTMLElement>(".agv-map-center")!;
    const at = { clientX: 900 + parseFloat(mark.style.left) + parseFloat(mark.style.width) / 2, clientY: 500 + parseFloat(mark.style.top) + parseFloat(mark.style.height) / 2 };
    press(map, "pointerdown", at); press(map, "pointerup", at);
    const [tx, ty] = cam();
    expect(tx).toBeCloseTo(center[0], 3); expect(ty).toBeCloseTo(center[1], 3);
    expect(host.querySelector(".agv-marquee")).toBeNull(); // 지도 누름은 판의 사각 선택을 시작하지 않는다
    // 지도 밖에서 놓은 누름은 끝난다 — 단추를 뗀 채 지도에 들어와도 화면이 안 움직인다(Codex 리뷰 중간 1)
    const moved = worldEl().style.transform;
    press(map, "pointerdown", { clientX: 905, clientY: 505 }); const pressed = worldEl().style.transform;
    act(() => { document.body.dispatchEvent(new MouseEvent("pointerup", { bubbles: true })); }); // 창에서 놓음
    press(map, "pointermove", { clientX: 1000, clientY: 600, buttons: 1 });
    expect(worldEl().style.transform).toBe(pressed);
    // 놓은 소식을 못 받아도(포인터 캡처 없는 곳) 단추를 뗀 채 들어온 움직임에서 끝난다
    press(map, "pointerdown", { clientX: 905, clientY: 505 });
    press(map, "pointermove", { clientX: 1000, clientY: 600, buttons: 0 });
    press(map, "pointermove", { clientX: 1010, clientY: 610, buttons: 1 });
    expect(worldEl().style.transform).toBe(pressed); expect(pressed).not.toBe(moved);
    // 막대·지도 위 두 번 클릭·우클릭은 카드 동작(들어가기·크게 보기·카드 메뉴)을 하지 않는다
    const props = render();
    act(() => { host.querySelector(".agv-zoombar")!.dispatchEvent(new MouseEvent("dblclick", { bubbles: true })); });
    act(() => { host.querySelector(".agv-map")!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true })); });
    expect(props.onEnter).not.toHaveBeenCalled(); expect(props.onPreview).not.toHaveBeenCalled(); expect(document.querySelector(".agv-card-menu")).toBeNull();
    // 다시 열어도 지도는 열린 채 · 끄면 사라진다
    act(() => root.unmount()); root = createRoot(host); render();
    expect(host.querySelector(".agv-map")).not.toBeNull();
    tap(btn("지도 닫기")); expect(host.querySelector(".agv-map")).toBeNull();
  });

  it("왼쪽 도구 막대 = 캔버스 막대의 4단추(선택·손·되돌리기·다시) — 손이면 카드 위에서도 왼쪽 끌기 = 화면 이동, Esc = 손 → 선택, 막대 누름은 고른 카드를 안 풂, 맞추기는 막대 자리를 비운다(설계 v3 §5)", () => {
    render();
    const tap = (el: Element) => act(() => { el.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
    const rail = () => host.querySelector<HTMLElement>(".scene-tool-rail")!;
    const tool = (title: string) => rail().querySelector<HTMLButtonElement>(`button[title="${title}"]`)!;
    const card = (index: number) => host.querySelector<HTMLElement>(`[data-graph-card="${matthew[index].path}"]`)!;
    const cam = () => { const m = /translate\(([-\d.e]+)px, ([-\d.e]+)px\) scale\(([-\d.e]+)\)/.exec(host.querySelector<HTMLElement>(".agv-world")!.style.transform)!; return m.slice(1).map(Number); };
    expect(rail().getAttribute("aria-label")).toBe("그래프 도구");
    expect([...rail().querySelectorAll("button")].map((b) => b.title)).toEqual(["선택", "손 — 끌어서 화면 이동", "되돌리기 (Ctrl+Z)", "다시 (Ctrl+Shift+Z)"]);
    expect(tool("선택").getAttribute("aria-pressed")).toBe("true");
    // 맞추기 — 카드가 왼쪽 막대(54px) 밑에 깔리지 않는다: 여백 30 을 막대 오른쪽부터 센다, 오른쪽은 조절판(258) 앞까지
    const [fx, , fz] = cam();
    for (const el of host.querySelectorAll<HTMLElement>("[data-graph-card]")) {
      expect(fx + parseFloat(el.style.left) * fz).toBeGreaterThanOrEqual(54 + 30 - 0.5);
      expect(fx + (parseFloat(el.style.left) + parseFloat(el.style.width)) * fz).toBeLessThanOrEqual(1200 - 258 - 30 + 0.5);
    }
    // 카드를 고른 채 막대를 눌러도(손 고르기) 고른 카드는 그대로
    click(card(0));
    expect(card(0).classList.contains("sel")).toBe(true);
    press(tool("손 — 끌어서 화면 이동"), "pointerdown"); tap(tool("손 — 끌어서 화면 이동")); press(tool("손 — 끌어서 화면 이동"), "pointerup");
    expect(card(0).classList.contains("sel")).toBe(true);
    expect(tool("손 — 끌어서 화면 이동").getAttribute("aria-pressed")).toBe("true");
    expect(host.querySelector(".agv")!.classList.contains("agv-hand")).toBe(true); // 판 덮개(asset-graph.css .agv.agv-hand::after)
    // 손 — 카드 위에서 왼쪽 끌기 = 화면만 움직인다(카드 자리·고름 그대로, 사각 선택 없음)
    const [x0, y0, z0] = cam(), before = [card(1).style.left, card(1).style.top];
    press(card(1), "pointerdown", { clientX: 100, clientY: 100 });
    press(card(1), "pointermove", { clientX: 160, clientY: 130 });
    expect(host.querySelector(".agv-marquee")).toBeNull();
    press(card(1), "pointerup", { clientX: 160, clientY: 130 });
    near(cam(), [x0 + 60, y0 + 30, z0]);
    expect([card(1).style.left, card(1).style.top]).toEqual(before);
    expect([card(0).classList.contains("sel"), card(1).classList.contains("sel")]).toEqual([true, false]);
    // Esc — 먼저 손 → 선택(고른 카드는 그대로), 한 번 더 = 고른 카드 풀기
    key("Escape");
    expect(tool("선택").getAttribute("aria-pressed")).toBe("true"); expect(host.querySelector(".agv")!.classList.contains("agv-hand")).toBe(false);
    expect(card(0).classList.contains("sel")).toBe(true);
    key("Escape");
    expect(card(0).classList.contains("sel")).toBe(false);
    // 되돌리기·다시 단추 = Ctrl+Z·Ctrl+Shift+Z 와 같다(조절판 묶기 바꿈)
    const seg = () => [...host.querySelectorAll(".agv-seg button")].map((b) => b.getAttribute("aria-pressed"));
    act(() => (host.querySelectorAll(".agv-seg button")[1] as HTMLElement).click());
    expect(seg()).toEqual(["false", "true"]);
    tap(tool("되돌리기 (Ctrl+Z)")); expect(seg()).toEqual(["true", "false"]);
    tap(tool("다시 (Ctrl+Shift+Z)")); expect(seg()).toEqual(["false", "true"]);
  });

  const combo = (name: string, init: KeyboardEventInit = {}) => act(() => {
    (document.activeElement ?? document.body).dispatchEvent(new KeyboardEvent("keydown", { key: name, ctrlKey: true, bubbles: true, cancelable: true, ...init }));
  });
  const at = (el: Element) => [parseFloat((el as HTMLElement).style.left), parseFloat((el as HTMLElement).style.top)];
  const near = (actual: number[], expected: number[]) => actual.forEach((value, index) => expect(value).toBeCloseTo(expected[index], 6));
  // 건드리지 않은 카드 — 다른 카드를 고정하면 배치가 다시 돌아 묶음 무게중심(반발력)이 아주 조금 달라진다(소수점 아래). 1px 안이면 그대로다
  const still = (actual: number[], expected: number[]) => actual.forEach((value, index) => expect(Math.abs(value - expected[index])).toBeLessThan(1));

  it("키워드 점을 끌면 그 점의 카드가 같이 움직이고 놓은 자리에 남는다 · Ctrl+Z 되돌리기 · Ctrl+Shift+Z 다시 하기(Jay 11-26)", () => {
    render();
    const anchor = () => host.querySelector('[data-graph-anchor="kw:바디"]')!;
    const card = (index: number) => host.querySelector(`[data-graph-card="${matthew[index].path}"]`)!;
    const [a0, member0, other0] = [at(anchor()), at(card(0)), at(card(5))]; // 0 = 바디 카드(주 이음 바디) · 5 = mtw_aa(바디와 무관)
    press(anchor(), "pointerdown", { clientX: 10, clientY: 10 });
    press(anchor(), "pointermove", { clientX: 70, clientY: 40 });
    const [dx, dy] = [at(anchor())[0] - a0[0], at(anchor())[1] - a0[1]];
    expect(dx).toBeGreaterThan(0);
    expect(dy).toBeGreaterThan(0);
    near(at(card(0)), [member0[0] + dx, member0[1] + dy]); // 같이 끌려온다
    expect(at(card(5))).toEqual(other0);
    press(anchor(), "pointerup", { clientX: 70, clientY: 40 });
    near(at(anchor()), [a0[0] + dx, a0[1] + dy]); // 놓은 자리에 남는다(배치를 다시 돌아도)
    near(at(card(0)), [member0[0] + dx, member0[1] + dy]); // 따라온 카드도 놓은 자리 그대로 — 다시 배치하며 튀지 않는다(실측 11-26)
    expect(anchor().classList.contains("sel")).toBe(false); // 끈 것은 누르기(고르기)가 아니다
    combo("z");
    near(at(anchor()), a0);
    combo("Z", { shiftKey: true });
    near(at(anchor()), [a0[0] + dx, a0[1] + dy]);
  });

  it("조절판 값도 Ctrl+Z 로 되돌린다 — 막대를 이어 움직인 것은 한 칸, 열기·접기는 칸이 아니다(Jay 11-26)", () => {
    render();
    const slider = host.querySelector<HTMLInputElement>('.agv-sec input[type="range"]')!; // 연결 칸의 막대 = 키워드 수
    const slide = (value: string) => act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(slider, value);
      slider.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const seg = () => [...host.querySelectorAll(".agv-seg button")].map((b) => b.getAttribute("aria-pressed"));
    press(slider, "pointerdown");
    slide("3"); slide("2");
    act(() => (host.querySelectorAll(".agv-seg button")[1] as HTMLElement).click()); // 묶기 = 태그
    act(() => (host.querySelectorAll(".agv-sec > header")[1] as HTMLElement).click()); // '표시' 접기 — 칸이 아니다
    expect([slider.value, seg()]).toEqual(["2", ["false", "true"]]);
    combo("z");
    expect([slider.value, seg()]).toEqual(["2", ["true", "false"]]);
    combo("z");
    expect(slider.value).toBe("6"); // 3·2 를 이어 움직인 것은 한 칸
    expect(JSON.parse(localStorage.getItem("ch.assets.graph.settings")!).keywordCount).toBe(6); // 되돌린 값도 기억한다
    combo("z"); // 더 되돌릴 것이 없으면 그대로
    expect(slider.value).toBe("6");
    expect(host.querySelectorAll(".agv-sec")[1].classList.contains("open")).toBe(false); // 접은 것은 그대로
    combo("y");
    expect([slider.value, seg()]).toEqual(["2", ["true", "false"]]);
  });

  it("조절판 접기 = 연결·표시·장력 아이콘 막대 — 아이콘은 그 칸만, 마지막은 모두 펼침 · 기억 · 되돌리기 밖 · 판 가운데는 판 전체 기준(Jay 12-04 시안 B)", () => {
    render();
    const tap = (el: Element) => act(() => { el.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
    const fold = () => tap(host.querySelector('.agv-sec > header button[aria-label="조절판 접기"]')!);
    const mini = () => host.querySelector(".agv-mini");
    const item = (label: string) => mini()!.querySelector(`button[aria-label="${label}"]`)!;
    const opened = () => [...host.querySelectorAll(".agv-sec")].map((s) => s.classList.contains("open"));
    const saved = () => JSON.parse(localStorage.getItem("ch.assets.graph.settings")!);
    const cam = () => { const m = /translate\(([-\d.e]+)px, ([-\d.e]+)px\) scale\(([-\d.e]+)\)/.exec(host.querySelector<HTMLElement>(".agv-world")!.style.transform)!; return m.slice(1).map(Number); };
    expect(mini()).toBeNull();
    act(() => (host.querySelectorAll(".agv-seg button")[1] as HTMLElement).click()); // 묶기 = 태그(되돌리기 한 칸)
    fold();
    expect(host.querySelector(".agv-panel")).toBeNull();
    expect([...mini()!.querySelectorAll("button")].map((b) => b.getAttribute("aria-label"))).toEqual(["연결 칸 열기", "표시 칸 열기", "장력 칸 열기", "모두 펼치기"]);
    expect(item("장력 칸 열기").classList.contains("on")).toBe(true); // 장력 켬 = 라임
    expect(host.querySelectorAll(".agv-zoombar")).toHaveLength(1); // 줌 막대와 다른 이름 — 줌 막대를 찾는 곳이 헷갈리지 않는다
    expect(saved().panelMini).toBe(true);
    // 접힌 막대는 판을 거의 안 가린다 — 확대 가운데 = 왼쪽 도구 막대(54)만 뺀 가운데(627, 400). 펼친 조절판일 땐 그 폭(258)도 뺐다
    const [x0, y0, z0] = cam();
    tap(host.querySelector('.agv-zoombar button[aria-label="확대"]')!);
    const [x1, y1, z1] = cam();
    expect((627 - x1) / z1).toBeCloseTo((627 - x0) / z0, 6); expect((400 - y1) / z1).toBeCloseTo((400 - y0) / z0, 6);
    // 누름이 판 초점을 가져가지 않는다(줌 막대처럼) · 접기는 되돌리기 칸이 아니다 — Ctrl+Z 는 묶기만 되돌리고 접힌 채
    const down = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
    act(() => { mini()!.dispatchEvent(down); });
    expect(down.defaultPrevented).toBe(true);
    combo("z");
    expect(saved().groupBy).toBe("keyword"); expect(mini()).not.toBeNull();
    // 아이콘 = 그 칸만 펼친 조절판
    tap(item("표시 칸 열기"));
    expect(mini()).toBeNull(); expect(opened()).toEqual([false, true, false]);
    fold(); tap(item("모두 펼치기"));
    expect(opened()).toEqual([true, true, true]);
    // 다시 열어도 접힌 채(이 브라우저에 기억)
    fold();
    act(() => root.unmount()); root = createRoot(host); render();
    expect(mini()).not.toBeNull(); expect(host.querySelector(".agv-panel")).toBeNull();
  });

  it("A 를 누른 채 끌면 끄는 방향으로 한 줄 정리 — 누른 키워드의 카드·고른 카드, 기준 카드는 그 자리, 놓으면 남고 Ctrl+Z(후디니식, Jay 11-26)", () => {
    render();
    const card = (index: number) => host.querySelector(`[data-graph-card="${matthew[index].path}"]`)!;
    const plain = (type: "keydown" | "keyup", name: string) => act(() => {
      (document.activeElement ?? document.body).dispatchEvent(new KeyboardEvent(type, { key: name, code: "KeyA", bubbles: true, cancelable: true }));
    });
    const [stepX, stepY] = [170 + 16, Math.round(170 * 9 / 16) + 2 + 16]; // 카드 너비·높이 + 틈
    const start = [0, 1, 2, 3, 4].map((index) => at(card(index)));
    click(host.querySelector('[data-graph-anchor="kw:바디"]')!); // 바디 = 카드 0·1·2
    plain("keydown", "a");
    expect(host.querySelector(".agv")!.classList.contains("agv-align")).toBe(true);
    press(card(1), "pointerdown", { clientX: 10, clientY: 10 });
    press(card(1), "pointermove", { clientX: 110, clientY: 20 }); // 오른쪽
    const ref = at(card(1));
    expect(ref).toEqual(start[1]); // 기준 카드는 그 자리
    const row = [0, 2].map((index) => at(card(index)));
    expect(row.map(([, y]) => y)).toEqual([ref[1], ref[1]]);
    expect(row.map(([x]) => Math.round(x - ref[0])).sort((a, b) => a - b)).toEqual([stepX, stepX * 2]);
    press(card(1), "pointermove", { clientX: 15, clientY: 110 }); // 끄는 중에 아래로 바꾸면 세로 한 줄
    const column = [0, 2].map((index) => at(card(index)));
    expect(column.map(([x]) => x)).toEqual([ref[0], ref[0]]);
    expect(column.map(([, y]) => Math.round(y - ref[1])).sort((a, b) => a - b)).toEqual([stepY, stepY * 2]);
    expect(at(card(3))).toEqual(start[3]); // 미리 보기 동안 대상 밖은 그대로(놓은 뒤에는 나머지가 비켜 다시 놓일 수 있다)
    press(card(1), "pointerup", { clientX: 15, clientY: 110 });
    expect([0, 2].map((index) => at(card(index)))).toEqual(column); // 놓은 자리에 남는다(배치를 다시 돌아도)
    combo("z");
    [0, 1, 2].forEach((index) => near(at(card(index)), start[index]));
    // 고른 카드(2장 이상)가 있으면 그것이 대상 — 왼쪽으로 끌면 기준 카드 왼쪽에 붙는다. A 를 누른 채의 누름은 고르기가 아니다(먼저 고르고 A).
    plain("keyup", "a");
    click(card(3));
    click(card(4), { ctrlKey: true });
    plain("keydown", "a");
    press(card(3), "pointerdown", { clientX: 200, clientY: 10 });
    press(card(3), "pointermove", { clientX: 100, clientY: 10 });
    press(card(3), "pointerup", { clientX: 100, clientY: 10 });
    near(at(card(4)), [start[3][0] - stepX, start[3][1]]);
    plain("keyup", "a");
    expect(host.querySelector(".agv")!.classList.contains("agv-align")).toBe(false);
  });

  it("H = 고른 것 둘레로 정렬 — 고른 키워드면 그 점의 카드를 점 둘레 첫 고리에, 고른 카드면 마지막에 누른 카드 둘레에(Jay 11-26)", () => {
    render();
    const card = (index: number) => host.querySelector(`[data-graph-card="${matthew[index].path}"]`)!;
    const centerOf = (index: number) => { const [x, y] = at(card(index)); return [x + 170 / 2, y + (Math.round(170 * 9 / 16) + 2) / 2]; };
    const [cellW, cellH] = [170 + 16, Math.round(170 * 9 / 16) + 2 + 16];
    const ring = ([x, y]: number[], [cx, cy]: number[]) => Math.max(Math.round(Math.abs(x - cx) / cellW * 100) / 100, Math.round(Math.abs(y - cy) / cellH * 100) / 100);
    const start = [0, 1, 2, 5].map(centerOf);
    click(host.querySelector('[data-graph-anchor="kw:바디"]')!);
    key("h");
    const anchor = at(host.querySelector('[data-graph-anchor="kw:바디"]')!);
    expect([0, 1, 2].map((index) => ring(centerOf(index), anchor))).toEqual([1, 1, 1]); // 첫 고리 = 한 칸 둘레
    expect(new Set([0, 1, 2].map((index) => centerOf(index).join(","))).size).toBe(3); // 서로 다른 칸
    still(centerOf(5), start[3]); // 바디 밖은 그대로
    combo("z");
    [0, 1, 2].forEach((index) => near(centerOf(index), start[index]));
    // 고른 카드 셋 — 마지막에 누른 카드가 기준(그 자리), 나머지는 그 둘레
    key("Escape");
    click(card(3));
    click(card(4), { ctrlKey: true });
    click(card(5), { ctrlKey: true });
    const hub = centerOf(5);
    key("h");
    expect(centerOf(5)).toEqual(hub);
    expect([3, 4].map((index) => ring(centerOf(index), hub))).toEqual([1, 1]);
  });

  it("장력을 바꾼 채 옮긴 점도 놓은 자리에 남고, 장력을 되돌리면 원과 같이 안쪽으로 온다 — 같이 끌려온 카드도(Jay 11-26)", () => {
    render();
    const repel = host.querySelectorAll(".agv-sec")[2].querySelectorAll<HTMLInputElement>('input[type="range"]')[1];
    const slide = (value: string) => act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(repel, value);
      repel.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const anchor = () => host.querySelector('[data-graph-anchor="kw:바디"]')!;
    const member = () => host.querySelector(`[data-graph-card="${matthew[0].path}"]`)!; // 바디가 주 키워드
    slide("20");
    press(anchor(), "pointerdown", { clientX: 10, clientY: 10 });
    press(anchor(), "pointermove", { clientX: 70, clientY: 40 });
    const [dropped, memberAt] = [at(anchor()), at(member())];
    press(anchor(), "pointerup", { clientX: 70, clientY: 40 });
    near(at(anchor()), dropped); // 놓은 자리 그대로
    near(at(member()), memberAt);
    slide("10");
    const back = at(anchor());
    expect(Math.hypot(back[0], back[1])).toBeLessThan(Math.hypot(dropped[0], dropped[1]) * 0.9); // 원과 같이 안쪽으로
    near(at(member()), [memberAt[0] + back[0] - dropped[0], memberAt[1] + back[1] - dropped[1]]); // 카드도 점과 같은 만큼
  });

  it("가운데를 고르면 A·H 가 점(키워드·태그)을 옮긴다 — H = 가운데 둘레 같은 간격, A 끌기 = 끄는 방향 한 줄, 놓으면 남고 Ctrl+Z(Jay 11-26)", () => {
    render();
    const dots = () => [...host.querySelectorAll("[data-graph-anchor]")];
    const plain = (type: "keydown" | "keyup", name: string) => act(() => {
      (document.activeElement ?? document.body).dispatchEvent(new KeyboardEvent(type, { key: name, code: "KeyA", bubbles: true, cancelable: true }));
    });
    const before = dots().map(at);
    click(host.querySelector("[data-graph-center]")!);
    key("h");
    // 점 자리(left/top = 점 가운데, 가운데 폴더 = 0,0) 의 각도 — 가로는 1.45 배 늘인 타원이라 나눠서 잰다
    const angles = dots().map((dot) => { const [x, y] = at(dot); return Math.atan2(y, x / 1.45); }).sort((a, b) => a - b);
    angles.forEach((angle, i) => expect(i ? angle - angles[i - 1] : angle + Math.PI * 2 - angles[angles.length - 1]).toBeCloseTo((Math.PI * 2) / angles.length, 3));
    combo("z");
    dots().forEach((dot, i) => near(at(dot), before[i]));
    // A 를 누른 채 오른쪽으로 끌기 = 점들이 기준 점 오른쪽으로 한 줄(가운데 높이가 같다)
    plain("keydown", "a");
    const ref = dots()[0], refAt = at(ref);
    press(ref, "pointerdown", { clientX: 10, clientY: 10 });
    press(ref, "pointermove", { clientX: 110, clientY: 20 });
    expect(at(ref)).toEqual(refAt); // 기준 점은 그 자리
    dots().forEach((dot) => { expect(at(dot)[1]).toBeCloseTo(refAt[1], 6); expect(at(dot)[0]).toBeGreaterThanOrEqual(refAt[0]); });
    press(ref, "pointerup", { clientX: 110, clientY: 20 });
    dots().forEach((dot) => expect(at(dot)[1]).toBeCloseTo(refAt[1], 6)); // 놓은 자리에 남는다
    plain("keyup", "a");
    combo("z");
    dots().forEach((dot, i) => near(at(dot), before[i]));
  });

  it("고른 카드 여럿 중 하나를 끌면 고른 카드가 전부 같이 움직이고 놓은 자리에 남는다 · 고르지 않은 카드는 그 한 장만(Jay 11-26)", () => {
    render();
    const card = (index: number) => host.querySelector(`[data-graph-card="${matthew[index].path}"]`)!;
    const start = [0, 1, 2, 3].map((index) => at(card(index)));
    click(card(0));
    click(card(1), { ctrlKey: true });
    click(card(2), { ctrlKey: true });
    press(card(1), "pointerdown", { clientX: 10, clientY: 10 });
    press(card(1), "pointermove", { clientX: 90, clientY: 50 });
    const [dx, dy] = [at(card(1))[0] - start[1][0], at(card(1))[1] - start[1][1]];
    expect(dx).toBeGreaterThan(0);
    [0, 2].forEach((index) => near(at(card(index)), [start[index][0] + dx, start[index][1] + dy])); // 같이 끌려온다
    expect(at(card(3))).toEqual(start[3]); // 고르지 않은 카드는 그대로
    press(card(1), "pointerup", { clientX: 90, clientY: 50 });
    [0, 1, 2].forEach((index) => near(at(card(index)), [start[index][0] + dx, start[index][1] + dy])); // 놓은 자리에 남는다
    expect(host.querySelectorAll("[data-graph-card].sel").length).toBe(3); // 끈 것은 고르기를 바꾸지 않는다
    combo("z"); // 되돌리기 한 칸으로 셋 다
    [0, 1, 2].forEach((index) => near(at(card(index)), start[index]));
    // 고르지 않은 카드를 끌면 그 한 장만
    press(card(3), "pointerdown", { clientX: 10, clientY: 10 });
    press(card(3), "pointermove", { clientX: 90, clientY: 10 });
    [0, 1, 2].forEach((index) => near(at(card(index)), start[index])); // 끄는 동안 고른 카드는 안 따라온다
    press(card(3), "pointerup", { clientX: 90, clientY: 10 });
    expect(at(card(3))).not.toEqual(start[3]);
  });

  it("빠르게 끌어 놓아도(마지막 이동을 그리기 전에 놓기) 놓은 자리에 남는다 — 카드 한 장·고른 카드 여럿·키워드 점, 고르기 그대로·끄는 표시 없음·다시 열어도 그 자리(Jay 11-27)", () => {
    const card = (index: number) => host.querySelector(`[data-graph-card="${matthew[index].path}"]`)!;
    const anchor = () => host.querySelector('[data-graph-anchor="kw:바디"]')!;
    const fire = (el: Element, type: string, x: number, y: number) =>
      el.dispatchEvent(new MouseEvent(type, { bubbles: true, button: 0, clientX: x, clientY: y }));
    // 놓기는 마지막 이동(60,30)보다 더 간 자리(120,60) — 빠른 손은 마지막 이동과 놓기 사이에도 움직인다
    const fast = (el: Element) => act(() => { fire(el, "pointerdown", 10, 10); fire(el, "pointermove", 60, 30); fire(el, "pointerup", 120, 60); });
    const slow = (el: Element) => { press(el, "pointerdown", { clientX: 10, clientY: 10 }); press(el, "pointermove", { clientX: 120, clientY: 60 }); press(el, "pointerup", { clientX: 120, clientY: 60 }); };
    const fresh = () => { act(() => root.unmount()); localStorage.clear(); root = createRoot(host); render(); };
    const reopen = () => { act(() => root.unmount()); root = createRoot(host); render(); };
    const pickTwo = () => { click(card(0)); click(card(1), { ctrlKey: true }); };

    // 기준 = 천천히 끈 자리(이동마다 그림)
    render();
    slow(card(3));
    const oneSlow = at(card(3));
    fresh();
    pickTwo();
    slow(card(1));
    const groupSlow = [at(card(0)), at(card(1))];
    fresh();
    slow(anchor());
    const dotSlow = at(anchor());

    // 카드 한 장
    fresh();
    const one0 = at(card(3));
    fast(card(3));
    near(at(card(3)), oneSlow);
    expect(at(card(3))).not.toEqual(one0);
    expect(card(3).classList.contains("sel")).toBe(false); // 끈 것은 누르기(고르기)가 아니다
    expect(host.querySelectorAll("[data-graph-card].dragging").length).toBe(0); // 늦게 그려진 끄는 자리가 남지 않는다
    reopen();
    near(at(card(3)), oneSlow); // 고정됐다 — 다시 열어도 그 자리

    // 고른 카드 여럿
    fresh();
    pickTwo();
    fast(card(1));
    near(at(card(0)), groupSlow[0]);
    near(at(card(1)), groupSlow[1]);
    expect(host.querySelectorAll("[data-graph-card].sel").length).toBe(2);
    reopen();
    near(at(card(1)), groupSlow[1]);

    // 키워드 점
    fresh();
    fast(anchor());
    near(at(anchor()), dotSlow);
    expect(anchor().classList.contains("sel")).toBe(false);
    reopen();
    near(at(anchor()), dotSlow);
  });

  it("끄는 동안 이동마다 판 전체를 다시 그리지 않는다 — 카드 한 장·고른 여럿·키워드 점, 그래도 끄는 자리·선이 따라오고 놓으면 그 자리·취소하면 제자리(Jay 11-27)", () => {
    let commits = 0;
    const show = () => act(() => root.render(<Profiler id="graph" onRender={() => { commits++; }}>
      <AssetGraphView project="P" place="place-1" store={makeStore("ch.assets.")} centerLabel="매튜" dirSegments={["assets", "CH", "매튜"]}
        cards={graphCards(false, [], [], matthew)} meta={{}} scale={1} fit="cover" tagResetSignal={0}
        onEnter={vi.fn()} onPreview={vi.fn()} onSetTags={vi.fn()} onAddTags={vi.fn()} onRemoveTags={vi.fn()} />
    </Profiler>));
    const card = (index: number) => host.querySelector(`[data-graph-card="${matthew[index].path}"]`)!;
    const anchor = () => host.querySelector('[data-graph-anchor="kw:바디"]')!;
    const lineOf = (index: number) => host.querySelector<SVGLineElement>(`line[data-c="${matthew[index].path}"]`)!;
    const end = (line: SVGLineElement) => [Number(line.getAttribute("x1")), Number(line.getAttribute("y1"))];
    const move = (el: Element, x: number, y: number) => press(el, "pointermove", { clientX: x, clientY: y });
    show();

    // 카드 한 장 — 첫 이동(끌기 시작)만 그리고, 그 뒤 이동은 커밋 없이 카드와 그 선이 같이 간다
    const one0 = at(card(3)), line0 = end(lineOf(3));
    press(card(3), "pointerdown", { clientX: 10, clientY: 10 });
    move(card(3), 40, 20);
    const startCommits = commits;
    move(card(3), 80, 40);
    move(card(3), 120, 60);
    expect(commits).toBe(startCommits); // 이동마다 다시 그리지 않는다
    const [dx, dy] = [at(card(3))[0] - one0[0], at(card(3))[1] - one0[1]];
    expect(dx).toBeGreaterThan(0);
    near(end(lineOf(3)), [line0[0] + dx, line0[1] + dy]); // 선도 같은 만큼
    const shown = at(card(3));
    press(card(3), "pointerup", { clientX: 120, clientY: 60 });
    near(at(card(3)), shown); // 놓으면 그 자리 — 튀지 않는다
    expect(card(3).getAnimations?.().length ?? 0).toBe(0); // 옛 자리에서 다시 미끄러지지 않는다

    // 고른 카드 여럿 — 같이 끄는 카드와 그 선도 커밋 없이 따라온다
    click(card(0));
    click(card(1), { ctrlKey: true });
    const g0 = [at(card(0)), at(card(1))], gl0 = end(lineOf(0));
    press(card(1), "pointerdown", { clientX: 10, clientY: 10 });
    move(card(1), 40, 30);
    const groupCommits = commits;
    move(card(1), 70, 50);
    move(card(1), 100, 70);
    expect(commits).toBe(groupCommits);
    const [gx, gy] = [at(card(1))[0] - g0[1][0], at(card(1))[1] - g0[1][1]];
    near(at(card(0)), [g0[0][0] + gx, g0[0][1] + gy]);
    near(end(lineOf(0)), [gl0[0] + gx, gl0[1] + gy]);
    const gShown = [at(card(0)), at(card(1))];
    press(card(1), "pointerup", { clientX: 100, clientY: 70 });
    near(at(card(0)), gShown[0]);
    near(at(card(1)), gShown[1]);

    // 키워드 점 — 점과 그 점의 카드가 커밋 없이 따라온다
    const a0 = at(anchor()), member0 = at(card(2));
    press(anchor(), "pointerdown", { clientX: 10, clientY: 10 });
    move(anchor(), 30, 20);
    const dotCommits = commits;
    move(anchor(), 60, 40);
    expect(commits).toBe(dotCommits);
    const [ax, ay] = [at(anchor())[0] - a0[0], at(anchor())[1] - a0[1]];
    expect(ax).toBeGreaterThan(0);
    near(at(card(2)), [member0[0] + ax, member0[1] + ay]); // 2 = 폴_바디(주 이음 바디)
    const aShown = at(anchor());
    press(anchor(), "pointerup", { clientX: 60, clientY: 40 });
    near(at(anchor()), aShown);

    // 취소(pointercancel) — 직접 옮긴 것이 남지 않고 제자리
    const c0 = at(card(4)), cl0 = end(lineOf(4));
    press(card(4), "pointerdown", { clientX: 10, clientY: 10 });
    move(card(4), 60, 40);
    move(card(4), 90, 60);
    press(card(4), "pointercancel", { clientX: 90, clientY: 60 });
    near(at(card(4)), c0);
    near(end(lineOf(4)), cl0);
    expect(host.querySelectorAll("[data-graph-card].dragging").length).toBe(0);
  });

  it("400장 끄기 — 이동마다 커밋 없음(이동 한 번에 드는 시간을 찍어 둔다)", () => {
    let commits = 0;
    const many = Array.from({ length: 400 }, (_, i) => file(`assets/CH/매튜/k${i % 12}_p${i % 7}_${i}.png`));
    act(() => root.render(<Profiler id="graph" onRender={() => { commits++; }}>
      <AssetGraphView project="P" place="place-400" store={makeStore("ch.assets.")} centerLabel="매튜" dirSegments={["assets", "CH", "매튜"]}
        cards={graphCards(false, [], [], many)} meta={{}} scale={1} fit="cover" tagResetSignal={0}
        onEnter={vi.fn()} onPreview={vi.fn()} onSetTags={vi.fn()} onAddTags={vi.fn()} onRemoveTags={vi.fn()} />
    </Profiler>));
    const target = host.querySelector(`[data-graph-card="${many[5].path}"]`)!;
    press(target, "pointerdown", { clientX: 10, clientY: 10 });
    press(target, "pointermove", { clientX: 40, clientY: 20 });
    const before = commits, t0 = performance.now();
    for (let i = 1; i <= 30; i++) press(target, "pointermove", { clientX: 40 + i * 3, clientY: 20 + i * 2 });
    const perMove = (performance.now() - t0) / 30, during = commits - before;
    console.info(`[graph-drag-400] 이동 1번 평균 ${perMove.toFixed(2)}ms · 이동 30번 동안 커밋 ${during}번`);
    press(target, "pointerup", { clientX: 130, clientY: 80 });
    expect(during).toBe(0); // 놓을 때의 한 번은 정상(놓은 자리를 그린다)
  });

  it("표시 칸 — 텍스트 표시 켜기/끄기 단추 · 텍스트 크기 막대가 글자 크기(--agv-text)를 바꾸고 둘 다 Ctrl+Z 로 돌아간다(Jay 11-26 시안)", () => {
    render();
    const box = () => host.querySelector<HTMLElement>(".agv")!;
    const display = () => host.querySelectorAll(".agv-sec")[1];
    // 파일명 표시(카드 위 글자) — 끄면 agv-noname, Ctrl+Z 로 돌아온다(11-27 부터 맨 위는 S·T·C 표시라 이름으로 찾는다)
    const nameSwitch = () => display().querySelector<HTMLButtonElement>('.agv-sw[aria-label="파일명 표시"]')!;
    act(() => nameSwitch().click());
    expect([box().classList.contains("agv-noname"), box().classList.contains("agv-nolabel")]).toEqual([true, false]);
    combo("z");
    expect(box().classList.contains("agv-noname")).toBe(false);
    const toggle = () => display().querySelector<HTMLButtonElement>('.agv-sw[aria-label="텍스트 표시"]')!;
    expect([box().classList.contains("agv-nolabel"), toggle().getAttribute("aria-checked")]).toEqual([false, "true"]);
    act(() => toggle().click());
    expect([box().classList.contains("agv-nolabel"), toggle().getAttribute("aria-checked")]).toEqual([true, "false"]);
    expect(display().querySelector('input[aria-label="텍스트 크기"]')!.closest(".agv-row")!.classList.contains("off")).toBe(true); // 끄면 크기 줄은 흐리게
    combo("z");
    expect(box().classList.contains("agv-nolabel")).toBe(false);
    const slider = display().querySelector<HTMLInputElement>('input[type="range"]')!; // 첫 막대 = 텍스트 크기
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(slider, "1.5");
      slider.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(box().style.getPropertyValue("--agv-text")).toBe("1.5");
    expect(JSON.parse(localStorage.getItem("ch.assets.graph.settings")!)).toMatchObject({ textSize: 1.5, textOn: true });
    combo("z");
    expect(box().style.getPropertyValue("--agv-text")).toBe("1");
  });

  it("가운데(폴더 이름)를 누르면 키워드·태그만 또렷하게 — 카드 전부 흐리게, 점 전부 강조, 다시 누르기·Esc 로 풀고 키워드를 누르면 그쪽으로(Jay 11-26 시안)", () => {
    render();
    const center = () => host.querySelector(".agv-center")!;
    click(center());
    expect(center().classList.contains("sel")).toBe(true);
    expect(host.querySelectorAll("[data-graph-card].dim").length).toBe(matthew.length);
    const anchors = host.querySelectorAll(".agv-kw, .agv-tag");
    expect(host.querySelectorAll(".agv-kw.lit, .agv-tag.lit").length).toBe(anchors.length);
    click(center()); // 다시 누르기 = 풀기
    expect([center().classList.contains("sel"), host.querySelectorAll("[data-graph-card].dim").length]).toEqual([false, 0]);
    click(center());
    key("Escape");
    expect(center().classList.contains("sel")).toBe(false);
    click(center());
    click(host.querySelector('[data-graph-anchor="kw:바디"]')!); // 그냥 누르기 = 그 점 하나로 바뀐다
    expect([center().classList.contains("sel"), host.querySelector('[data-graph-anchor="kw:바디"]')!.classList.contains("sel")]).toEqual([false, true]);
    expect(host.querySelectorAll("[data-graph-card].dim").length).toBe(matthew.length - 3);
  });

  it("장력 켜기/끄기 — 끄면 막대가 잠기고(손잡이 회색) 배치가 힘 계산 없이 돈다 · Ctrl+Z 로 다시 켠다(Jay 11-26 시안)", () => {
    render();
    const force = () => host.querySelectorAll(".agv-sec")[2];
    const sw = () => force().querySelector<HTMLButtonElement>("header .agv-sw")!;
    expect([sw().getAttribute("aria-checked"), force().classList.contains("force-off")]).toEqual(["true", false]);
    act(() => sw().click());
    expect([sw().getAttribute("aria-checked"), force().classList.contains("force-off"), force().classList.contains("open")]).toEqual(["false", true, true]); // 단추는 칸을 접지 않는다
    expect([...force().querySelectorAll<HTMLInputElement>('input[type="range"]')].map((input) => input.disabled)).toEqual([true, true, true, true]);
    const calls = vi.mocked(layoutGraph).mock.calls;
    expect(calls[calls.length - 1][2].still).toBe(true);
    combo("z");
    expect([sw().getAttribute("aria-checked"), force().querySelector<HTMLInputElement>('input[type="range"]')!.disabled]).toEqual(["true", false]);
  });

  it("파일 카드에 격자와 같은 표시·단축키 — R·G·B 컬러 띠 · D 비활성 · S 소스 · C 코멘트 · S·T·C 단추, 폴더 카드는 없다(Jay 11-26 시안)", () => {
    const [a, b] = [matthew[0].path, matthew[1].path];
    const props = render({
      meta: { [a]: { ...meta(["주인공"]), is_source: true, source_name: "x", color: "#ff453a" }, [b]: { ...meta([]), has_unread: true, comment_count: 2 } },
      disabled: new Set([b]), onColor: vi.fn(), onToggleDisabled: vi.fn(), onSource: vi.fn(), onToggleSource: vi.fn(), onComment: vi.fn(),
    });
    const card = (path: string) => host.querySelector(`[data-graph-card="${path}"]`)!;
    const [sA, tA] = [card(a).querySelector(".card-sf")!, card(a).querySelectorAll(".card-cm")[0]];
    expect([sA.classList.contains("on"), tA.classList.contains("on")]).toEqual([true, true]); // 소스·태그 있음 = 늘 보임
    expect(card(a).querySelector<HTMLElement>(".card-colorbar")!.getAttribute("style")).toMatch(/ff453a|255, 69, 58/i);
    expect([card(b).classList.contains("deactivated"), card(b).querySelectorAll(".card-cm")[1].classList.contains("alert")]).toEqual([true, true]);
    expect(host.querySelector(".agv-sec .agv-row")!.classList.contains("off")).toBe(true); // 파일만이면 깊이는 뜻이 없다
    // 단축키 — 두 장 고르고(마지막에 누른 것 = b)
    click(card(a));
    click(card(b), { ctrlKey: true });
    key("r");
    expect(props.onColor).toHaveBeenLastCalledWith([a, b], "#ff453a");
    key("d");
    expect(props.onToggleDisabled).toHaveBeenLastCalledWith([a, b]);
    key("s");
    expect(props.onSource).toHaveBeenLastCalledWith([a, b]);
    key("c");
    expect(props.onComment).toHaveBeenLastCalledWith(b);
    // 단추 — S = 그 카드 소스 켜기/끄기, T = 그 카드 태그 입력
    act(() => (sA as HTMLElement).click());
    expect(props.onToggleSource).toHaveBeenLastCalledWith(a);
    act(() => (tA as HTMLElement).click());
    expect(host.querySelector(".agv-tagpop")).not.toBeNull();
    // 폴더 카드는 격자처럼 표시·단축키가 없다
    act(() => root.render(<AssetGraphView {...props} cards={graphCards(true, [group("assets/CH/매튜", matthew)], [], [])} />));
    const folder = host.querySelector('[data-graph-card="assets/CH/매튜"]')!;
    expect(folder.querySelector(".card-tl")).toBeNull();
    expect(host.querySelector(".agv-sec .agv-row")!.classList.contains("off")).toBe(false);
    key("Escape");
    click(folder);
    key("g");
    expect(props.onColor).toHaveBeenCalledTimes(1);
  });

  it("S·T·C 표시를 끄면 단추 대신 S·T·C 자리 원 — 켜진 것만 색(소스·태그 라임, 안 읽은 코멘트 호박, 읽은 코멘트만 흰색), 폴더 카드는 없음 · Ctrl+Z · 다시 열어도 그대로(Jay 11-27 시안 v3)", () => {
    const [a, b, c, n] = [matthew[0].path, matthew[1].path, matthew[2].path, matthew[3].path];
    const metas = { [a]: { ...meta(["주인공"]), is_source: true, source_name: "x" }, [b]: { ...meta([]), has_unread: true, comment_count: 2 },
      [c]: { ...meta([]), comment_count: 1 }, [n]: meta([]) };
    const props = render({ meta: metas });
    const card = (path: string) => host.querySelector(`[data-graph-card="${path}"]`)!;
    const dots = (path: string) => [...card(path).querySelectorAll(".agv-dots i")].map((el) => el.className);
    const sw = () => host.querySelector<HTMLButtonElement>('button[aria-label="S·T·C 표시"]')!;
    // 조절판 '표시' 맨 위 줄 · 기본 켬 = 지금 그대로(단추)
    expect(sw().closest(".agv-row")).toBe(sw().closest(".agv-b")!.firstElementChild);
    expect(sw().getAttribute("aria-checked")).toBe("true");
    expect(card(a).querySelector(".card-tl")).not.toBeNull();
    expect(host.querySelector(".agv-dots")).toBeNull();
    click(card(n)); // 판에 초점 — 아래 Ctrl+Z 를 판이 받는다
    act(() => sw().click());
    expect(sw().getAttribute("aria-checked")).toBe("false");
    expect(host.querySelector(".card-tl")).toBeNull(); // 단추 없음(마우스를 올려도)
    expect(dots(a)).toEqual(["on", "on", ""]);
    expect(dots(b)).toEqual(["", "", "alert"]);
    expect(dots(c)).toEqual(["", "", "read"]);
    expect(dots(n)).toEqual(["", "", ""]); // 자리는 셋, 색은 없음(CSS 가 안 보이게)
    combo("z");
    expect(sw().getAttribute("aria-checked")).toBe("true");
    expect(card(a).querySelector(".card-tl")).not.toBeNull();
    combo("z", { shiftKey: true }); // 다시 하기 = 끔
    expect(host.querySelector(".card-tl")).toBeNull();
    // 다시 열어도 그대로 · 폴더 카드는 원 없음
    act(() => root.unmount()); root = createRoot(host);
    act(() => root.render(<AssetGraphView {...props} cards={graphCards(true, [group("assets/CH/매튜", matthew)], [file("assets/CH/x_바디.png")], [])}
      meta={{ "assets/CH/x_바디.png": { ...meta(["a"]) } }} />));
    expect(sw().getAttribute("aria-checked")).toBe("false");
    expect(card("assets/CH/매튜").querySelector(".agv-dots, .card-tl")).toBeNull();
    expect(dots("assets/CH/x_바디.png")).toEqual(["", "on", ""]);
  });

  it("장력을 바꾸면 카드·선이 옛 자리에서 새 자리로 미끄러진다 — 끝 자리는 배치 그대로, 끝나면 멈추고, 끌기를 시작하면 곧장 끝 자리(Jay 11-26 A안)", () => {
    const frames: FrameRequestCallback[] = [], dropped = new Set<number>();
    let done = 0; // 이 번호까지는 이미 돌았다(번호 = 1부터)
    vi.stubGlobal("matchMedia", (query: string) => ({ matches: false, media: query }));
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => frames.push(cb));
    vi.stubGlobal("cancelAnimationFrame", (id: number) => dropped.add(id));
    const pending = () => frames.map((_, i) => i + 1).filter((id) => id > done && !dropped.has(id));
    const run = (time: number) => { const id = pending()[0]; done = id; act(() => frames[id - 1](time)); };
    // 카드·점은 브라우저 애니메이션(Element.animate — jsdom 엔 없다)으로 옮긴다: 무엇을 얼마에서 시작했나·지웠나를 적고,
    //  진행(progress — 브라우저가 시작하기 전엔 0, 끝나면 null)은 시험이 정한다
    let progress: number | null = 0;
    const anims: { el: Element; from: string; cancel: ReturnType<typeof vi.fn>; pause: ReturnType<typeof vi.fn>; play: ReturnType<typeof vi.fn> }[] = [];
    Object.defineProperty(Element.prototype, "animate", { configurable: true, value(this: Element, keyframes: Keyframe[]) {
      const anim = { el: this, from: String(keyframes[0].transform), cancel: vi.fn(), pause: vi.fn(), play: vi.fn(),
        effect: { getComputedTiming: () => ({ progress }) } };
      anims.push(anim);
      return anim;
    } });
    const offset = (from: string) => from.match(/-?[\d.e-]+(?=px)/g)!.map(Number);
    try {
      render();
      const cards = () => [...host.querySelectorAll("[data-graph-card]")];
      const ids = cards().map((card) => card.getAttribute("data-graph-card")!);
      const x1 = (cardId: string) => parseFloat([...host.querySelectorAll("line[data-c]")].find((l) => l.getAttribute("data-c") === cardId)!.getAttribute("x1")!);
      const before = cards().map(at);
      const repel = host.querySelectorAll(".agv-sec")[2].querySelectorAll<HTMLInputElement>('input[type="range"]')[1];
      const slide = (value: string) => act(() => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(repel, value);
        repel.dispatchEvent(new Event("input", { bubbles: true }));
      });
      const worldEl = host.querySelector<HTMLElement>(".agv-world")!, world0 = worldEl.style.transform;
      slide("20");
      expect(worldEl.style.transform).toBe(world0); // 화면 맞춤이면 다시 맞춘 화면도 옛 화면에서 출발(아래에서 같이 간다)
      const after = cards().map(at); // left/top 은 곧장 끝 자리 — 옛 자리에서 오는 것은 애니메이션 몫
      const index = after.findIndex((p, i) => Math.abs(p[0] - before[i][0]) > 5), id = ids[index];
      expect(index).toBeGreaterThanOrEqual(0);
      const anim = anims.find((a) => a.el === cards()[index])!;
      offset(anim.from).forEach((value, axis) => expect(value).toBeCloseTo(before[index][axis] - after[index][axis], 6)); // 옛 자리만큼 비켜서 출발
      expect(anims.filter((a) => a.el.matches("[data-graph-anchor]")).every((a) => a.from.endsWith(" translate(-50%, -50%)"))).toBe(true); // 점의 가운데 맞춤은 그대로
      // 선 끝은 카드 애니메이션의 진행을 따라간다: 시작 전엔 옛 자리 → 진행만큼 → 끝나면 끝 자리, 그리고 멈춤
      const [x0, xe] = [before[index][0] + 85, after[index][0] + 85];
      expect(x1(id)).toBeCloseTo(x0, 6);
      run(1000);
      expect(x1(id)).toBeCloseTo(x0, 6); // 브라우저가 아직 시작 안 했다(400장은 첫 프레임이 길다) — 선만 먼저 가지 않는다
      progress = 0.4; run(1017);
      expect(x1(id)).toBeCloseTo(x0 + (xe - x0) * 0.4, 6);
      const worldMid = offset(worldEl.style.transform);
      progress = null; run(1400);
      expect(x1(id)).toBeCloseTo(xe, 6);
      expect(pending()).toHaveLength(0);
      const [w0, w1] = [offset(world0), offset(worldEl.style.transform)];
      expect(w1).not.toEqual(w0);
      worldMid.forEach((value, axis) => expect(value).toBeCloseTo(w0[axis] + (w1[axis] - w0[axis]) * 0.4, 3)); // 판도 같은 진행만큼
      // 미끄러지는 중에 값이 또 바뀌면 다시 배치하는 동안 카드를 세우고(pause), 새 배치는 지금 보이는 자리에서 이어 간다
      const lastEnd = () => { const results = vi.mocked(layoutGraph).mock.results; return (results[results.length - 1].value as ReturnType<typeof layoutGraph>).cards.get(id)!; };
      const second = anims.length;
      slide("0");
      progress = 0.3; run(2000);
      const xMid = x1(id), third = anims.length;
      slide("5");
      expect(anims.slice(second, third).every((a) => a.pause.mock.calls.length === 1 && a.cancel.mock.calls.length === 1)).toBe(true);
      const end = lastEnd(); // 장력 5 배치
      offset(anims.slice(third).find((a) => a.el === cards()[index])!.from).slice(0, 1).forEach((dx) => expect(dx).toBeCloseTo(xMid - end.x, 6));
      expect(x1(id)).toBeCloseTo(xMid, 6);
      // 미끄러지는 중에 카드를 끌기 시작하면 애니메이션을 지우고 선도 끝 자리로
      run(2100);
      expect(Math.abs(x1(id) - end.x)).toBeGreaterThan(1); // 아직 가는 중
      const target = cards()[index === 0 ? 1 : 0];
      press(target, "pointerdown", { clientX: 10, clientY: 10 });
      press(target, "pointermove", { clientX: 60, clientY: 10 });
      expect(pending()).toHaveLength(0);
      expect(anims.slice(third).every((a) => a.cancel.mock.calls.length === 1)).toBe(true);
      expect(x1(id)).toBeCloseTo(end.x, 6);
    } finally {
      delete (Element.prototype as { animate?: unknown }).animate;
    }
  });

  it("새 레퍼런스가 들어오면 원래 카드는 그 자리, 새 카드만 빈 곳에 NEW — 누르면 NEW 가 지워지고, 필터로 다시 보이는 카드는 새것이 아니다(Jay 11-26)", () => {
    const old = matthew.slice(0, 5), added = matthew.slice(5);
    const props = render({ cards: graphCards(false, [], [], old), treeKey: "t1" });
    const card = (path: string) => host.querySelector(`[data-graph-card="${path}"]`)!;
    const before = Object.fromEntries(old.map((f) => [f.path, at(card(f.path))]));
    const dots = Object.fromEntries([...host.querySelectorAll("[data-graph-anchor]")].map((d) => [d.getAttribute("data-graph-anchor")!, at(d)]));
    act(() => root.render(<AssetGraphView {...props} cards={graphCards(false, [], [], matthew)} treeKey="t2" />)); // 어셋 창이 폴더를 다시 읽어 3장이 생김
    old.forEach((f) => near(at(card(f.path)), before[f.path]));
    for (const [id, p] of Object.entries(dots)) { const d = host.querySelector(`[data-graph-anchor="${id}"]`); if (d) near(at(d), p); }
    expect(added.map((f) => [card(f.path).classList.contains("fresh"), card(f.path).querySelector(".agv-new")?.textContent])).toEqual(added.map(() => [true, "NEW"]));
    expect(old.some((f) => card(f.path).classList.contains("fresh"))).toBe(false);
    click(card(added[0].path));
    expect(card(added[0].path).classList.contains("fresh")).toBe(false); // 누르면 지운다
    expect(card(added[1].path).classList.contains("fresh")).toBe(true);
    // 필터로 줄었다가 다시 보이는 카드(폴더 내용은 그대로 — treeKey 같음)는 새것이 아니다
    act(() => root.render(<AssetGraphView {...props} cards={graphCards(false, [], [], old)} treeKey="t2" />));
    act(() => root.render(<AssetGraphView {...props} cards={graphCards(false, [], [], matthew)} treeKey="t2" />));
    expect([...host.querySelectorAll(".agv-card.fresh")].map((e) => e.getAttribute("data-graph-card")).sort())
      .toEqual(added.slice(1).map((f) => f.path).sort()); // 아직 안 누른 새 카드 둘만 — 다시 보인 원래 카드·누른 카드는 NEW 아님
  });

  it("카드 오른쪽 누르기 = 그 카드를 고르고 목록 메뉴 — 파일 = 크게 보기·정보·원본 복사(고른 파일 전부)·원본 위치·다운로드, 폴더 = 들어가기·원본 위치, Esc 로 닫힘, 점 위는 없음(Jay 11-26 시안·11-27 J4)", () => {
    const x = file("assets/CH/x_바디.png"), y = file("assets/CH/y_바디.png");
    const cards = graphCards(true, [group("assets/CH/매튜", matthew)], [x, y], []);
    const props = render({ cards, dirSegments: ["assets", "CH"], onInfo: vi.fn(), onCopyFiles: vi.fn(), onResolveFiles: vi.fn() });
    const right = (el: Element) => act(() => { el.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2, clientX: 300, clientY: 200 })); });
    const menu = () => document.body.querySelector(".agv-card-menu");
    const rows = () => [...menu()!.querySelectorAll<HTMLElement>("[data-menu]")].map((el) => el.dataset.menu);
    const row = (name: string) => menu()!.querySelector<HTMLElement>(`[data-menu="${name}"]`)!;
    const fileCard = host.querySelector(`[data-graph-card="${x.path}"]`)!;
    right(fileCard);
    expect(menu()?.querySelector(".folder-ctx-name")?.textContent).toBe("x_바디.png");
    expect(fileCard.classList.contains("sel")).toBe(true); // 우클릭한 카드는 고른 것으로
    expect(rows()).toEqual(["preview", "info", "copy", "reveal", "download", "resolve"]); // ◆ 다빈치로 보내기(Jay 12-14)
    press(row("reveal"), "pointerdown"); // 실제 마우스처럼 누르기 먼저 — 그래프 판이 초점을 가져가 메뉴가 닫히면 안 된다(격리 크롬에서 클릭이 안 먹던 것)
    expect(menu()).not.toBeNull();
    act(() => row("reveal").click());
    expect(vi.mocked(api.revealAsset)).toHaveBeenLastCalledWith("P", x.path);
    expect(menu()).toBeNull();
    right(fileCard);
    act(() => row("info").click());
    expect(vi.mocked(props.onInfo!)).toHaveBeenLastCalledWith(x, 300, 200);
    right(fileCard);
    act(() => row("preview").click());
    expect(vi.mocked(props.onPreview)).toHaveBeenLastCalledWith(x);
    // 고른 카드 안에서 우클릭 = 원본 복사는 고른 파일 전부(폴더 카드는 빼고)
    click(host.querySelector('[data-graph-card="assets/CH/매튜"]')!, { ctrlKey: true });
    click(host.querySelector(`[data-graph-card="${y.path}"]`)!, { ctrlKey: true });
    right(fileCard);
    expect(menu()?.querySelector(".folder-ctx-name small")?.textContent).toContain("2");
    act(() => row("copy").click());
    expect(vi.mocked(props.onCopyFiles!)).toHaveBeenLastCalledWith([x.path, y.path]);
    right(fileCard);
    act(() => row("resolve").click()); // 다빈치로 보내기도 원본 복사와 같은 묶음
    expect(vi.mocked(props.onResolveFiles!)).toHaveBeenLastCalledWith([x.path, y.path]);
    // 폴더 카드 = 들어가기·원본 위치 · Esc 로 닫힘
    right(host.querySelector('[data-graph-card="assets/CH/매튜"]')!);
    expect(menu()?.querySelector(".folder-ctx-name")?.textContent).toBe("매튜");
    expect(rows()).toEqual(["enter", "reveal"]);
    act(() => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); });
    expect(menu()).toBeNull();
    right(host.querySelector("[data-graph-anchor]")!); // 점 위는 메뉴 없음
    expect(menu()).toBeNull();
  });

  it("카드를 판 밖으로 끌면 끌어내기 — 그 순간 끄는 상태를 비우고 제자리(고정 없음)·파일만 싣고, 판 안은 그대로 옮기기 · 폴더만이거나 원본 끌기가 없으면 안내만(Jay 11-27 J1~J3)", () => {
    const x = file("assets/CH/x_바디.png"), y = file("assets/CH/y_바디.png");
    const cards = graphCards(true, [group("assets/CH/매튜", matthew)], [x, y], []);
    const onExportDrag = vi.fn();
    render({ cards, dirSegments: ["assets", "CH"], onExportDrag });
    const board = host.querySelector(".agv") as HTMLElement;
    board.getBoundingClientRect = () => ({ left: 0, top: 0, right: 1200, bottom: 800, width: 1200, height: 800, x: 0, y: 0, toJSON: () => ({}) });
    const card = (path: string) => host.querySelector(`[data-graph-card="${path}"]`)!;
    const hint = () => host.querySelector(".agv-drag-hint")?.textContent ?? null;
    const start = at(card(x.path));
    // 판 안 = 지금처럼 옮기기 + 안내·테두리
    press(card(x.path), "pointerdown", { clientX: 10, clientY: 10 });
    press(card(x.path), "pointermove", { clientX: 60, clientY: 10 });
    expect(at(card(x.path))[0]).toBeGreaterThan(start[0]);
    expect(hint()).toContain("파일 1장");
    expect(board.classList.contains("agv-export")).toBe(true);
    expect(onExportDrag).not.toHaveBeenCalled();
    // 판 밖 = 끌어내기 — 카드는 제자리, 안내·테두리 사라짐
    press(card(x.path), "pointermove", { clientX: 1300, clientY: 10 });
    expect(onExportDrag).toHaveBeenCalledTimes(1);
    expect(onExportDrag).toHaveBeenLastCalledWith([{ project: "P", path: x.path, name: x.name, type: "image" }]);
    expect(at(card(x.path))).toEqual(start);
    expect(hint()).toBeNull();
    expect(board.classList.contains("agv-export")).toBe(false);
    // 놓은 뒤(pointerup 이 안 와도) 마우스를 움직여도 카드가 따라오지 않고, 뒤늦은 pointerup 도 고정을 만들지 않는다
    press(board, "pointermove", { clientX: 500, clientY: 300 });
    press(board, "pointerup", { clientX: 500, clientY: 300 });
    expect(at(card(x.path))).toEqual(start);
    // 고른 카드 여럿 = 고른 파일 전부(폴더 카드는 빼고, 보이는 순서)
    click(card(y.path));
    click(card("assets/CH/매튜"), { ctrlKey: true });
    click(card(x.path), { ctrlKey: true });
    press(card(y.path), "pointerdown", { clientX: 10, clientY: 10 });
    press(card(y.path), "pointermove", { clientX: 60, clientY: 10 });
    expect(hint()).toContain("파일 2장");
    press(card(y.path), "pointermove", { clientX: 10, clientY: 900 });
    expect(onExportDrag).toHaveBeenLastCalledWith([x, y].map((f) => ({ project: "P", path: f.path, name: f.name, type: "image" })));
    // 폴더 카드만 = 부르지 않고 안내, 옮기기는 그대로
    click(card("assets/CH/매튜"));
    press(card("assets/CH/매튜"), "pointerdown", { clientX: 10, clientY: 10 });
    press(card("assets/CH/매튜"), "pointermove", { clientX: 1300, clientY: 10 });
    expect(onExportDrag).toHaveBeenCalledTimes(2);
    expect(hint()).toContain("폴더 카드는 끌어낼 수 없습니다");
    press(card("assets/CH/매튜"), "pointerup", { clientX: 1300, clientY: 10 });
  });

  it("원본 끌기가 없는 창에서는 판 밖으로 끌어도 옮기기만 하고 '격자 보기에서' 안내(Jay 11-27 J3)", () => {
    render();
    const board = host.querySelector(".agv") as HTMLElement;
    board.getBoundingClientRect = () => ({ left: 0, top: 0, right: 1200, bottom: 800, width: 1200, height: 800, x: 0, y: 0, toJSON: () => ({}) });
    const card = host.querySelector(`[data-graph-card="${matthew[0].path}"]`)!;
    const start = at(card);
    press(card, "pointerdown", { clientX: 10, clientY: 10 });
    press(card, "pointermove", { clientX: 1300, clientY: 10 });
    expect(host.querySelector(".agv-drag-hint")?.textContent).toContain("격자 보기에서");
    expect(board.classList.contains("agv-export")).toBe(false);
    expect(at(card)[0]).toBeGreaterThan(start[0]); // 지금처럼 끄는 중
    press(card, "pointerup", { clientX: 1300, clientY: 10 });
  });

  it("Ctrl+A = 보이는 카드 전부 고르기 — A 줄 맞추기와 섞이지 않는다(Jay 11-27 J5)", () => {
    render();
    click(host.querySelector(`[data-graph-card="${matthew[0].path}"]`)!);
    combo("a");
    expect(host.querySelectorAll("[data-graph-card].sel").length).toBe(matthew.length);
    expect(host.querySelector(".agv")!.classList.contains("agv-align")).toBe(false);
  });

  it("앱의 Ctrl+A 글자 긁기 막이가 걸려 있어도 Ctrl+A = 카드 전부 고르기(배포판 이후 검토 12-05)", () => {
    const guardRoot = createRoot(document.createElement("div"));
    act(() => guardRoot.render(<PageSelectAllGuard />)); // 앱이 한 번 거는 막이 — 언제나 preventDefault
    try {
      render();
      click(host.querySelector(`[data-graph-card="${matthew[0].path}"]`)!);
      combo("a");
      expect(host.querySelectorAll("[data-graph-card].sel").length).toBe(matthew.length);
    } finally {
      act(() => guardRoot.unmount());
    }
  });

  it("I 로 들어갔다 U 로 나와도 고른 카드가 그대로 — 곧바로 나와도(300ms 전) 다시 I 로 들어간다(Jay 11-26)", () => {
    const cards = graphCards(true, [group("assets/CH/매튜", matthew), group("assets/CH/미아", [file("assets/CH/미아/미아_바디.png")])], [], []);
    const first = render({ cards, dirSegments: ["assets", "CH"] });
    click(host.querySelector('[data-graph-card="assets/CH/미아"]')!);
    click(host.querySelector('[data-graph-card="assets/CH/매튜"]')!, { ctrlKey: true }); // 둘 고름 — 마지막에 누른 매튜가 I 의 대상
    key("i");
    expect(first.onEnter).toHaveBeenLastCalledWith("assets/CH/매튜");
    act(() => root.render(<div />)); // 들어가면 어셋 창은 그 자리의 그래프를 새로 그린다(자리 = key)
    const back = render({ cards, dirSegments: ["assets", "CH"] }); // U 로 나와 같은 자리
    const sel = (path: string) => host.querySelector(`[data-graph-card="${path}"]`)!.classList.contains("sel");
    expect([sel("assets/CH/매튜"), sel("assets/CH/미아")]).toEqual([true, true]);
    act(() => host.querySelector<HTMLElement>(".agv")!.focus()); // 키는 그래프 판으로
    key("i");
    expect(back.onEnter).toHaveBeenLastCalledWith("assets/CH/매튜");
  });

  it("I = 고른 카드 안으로(폴더 들어가기·파일 크게 보기) · U = 한 단계 밖으로(Jay 11-26)", () => {
    const props = render({ cards: graphCards(true, [group("assets/CH/매튜", matthew)], [file("assets/CH/x.png")], []), dirSegments: ["assets", "CH"] });
    key("i"); // 고른 카드가 없으면 아무 일도 없다
    expect([props.onEnter, props.onPreview].map((fn) => vi.mocked(fn).mock.calls.length)).toEqual([0, 0]);
    click(host.querySelector('[data-graph-card="assets/CH/매튜"]')!);
    key("i");
    expect(props.onEnter).toHaveBeenLastCalledWith("assets/CH/매튜");
    click(host.querySelector('[data-graph-card="assets/CH/x.png"]')!);
    key("I"); // 대문자(Shift)도 같다
    expect(props.onPreview).toHaveBeenLastCalledWith(expect.objectContaining({ path: "assets/CH/x.png" }));
    key("u");
    expect(props.onEnter).toHaveBeenLastCalledWith("assets");
  });

  const fileDrag = (target: Element, type: string, asset = false, generation = false) => act(() => {
    const event = new MouseEvent(type, { bubbles: true, cancelable: true, clientX: 340, clientY: 260 });
    Object.defineProperty(event, "dataTransfer", { value: { types: ["Files", ...(generation ? ["application/x-ch-genlist", "application/x-ch-gen"] : []), ...(asset ? ["application/x-ch-asset"] : [])],
      getData: () => "g1,g2", files: [new File(["image"], "same.png")], items: [], dropEffect: "none" } });
    target.dispatchEvent(event);
  });

  it("그래프 폴더는 그 폴더로 한 번만 받고 x-ch-asset은 거절한다", () => {
    const imported = vi.fn(async () => {});
    render({ cards: graphCards(true, [group("assets/CH/매튜", matthew)], [], []), onImportFiles: imported, importDir: "current" });
    const target = host.querySelector('[data-graph-card="assets/CH/매튜"]')!;
    fileDrag(target, "dragover"); expect(target.hasAttribute("data-file-drop")).toBe(true);
    expect(host.querySelector(".agv-file-drop-hint")?.textContent).toContain("매튜");
    fileDrag(target, "drop"); expect(imported).toHaveBeenCalledExactlyOnceWith(expect.any(Array), "assets/CH/매튜", undefined);
    fileDrag(target, "dragover", true); fileDrag(target, "drop", true); expect(imported).toHaveBeenCalledTimes(1);
  });

  it("그래프 폴더의 생성 형식+Files는 생성물 가져오기로 한 번만 받는다", () => {
    const generations = vi.fn(async () => {}), files = vi.fn(async () => {});
    render({ cards: graphCards(true, [group("assets/CH/매튜", matthew)], [], []), onImportFiles: files, onImportGenerations: generations });
    const target = host.querySelector('[data-graph-card="assets/CH/매튜"]')!;
    fileDrag(target,"dragover",false,true); expect(host.querySelector(".agv-file-drop-hint")?.textContent).not.toContain("개");
    fileDrag(target,"drop",false,true); expect(generations).toHaveBeenCalledExactlyOnceWith(["g1","g2"],"assets/CH/매튜",undefined);
    expect(files).not.toHaveBeenCalled();
  });

  it.each([false, true])("빈 그래프·필터로 가려진 카드도 최종 경로가 확인되면 놓은 자리를 고정한다 (hidden=%s)", async hidden => {
    let placed!: NonNullable<Parameters<NonNullable<AssetGraphViewProps["onImportFiles"]>>[2]>;
    const imported = vi.fn(async (_files, _dir, callback) => { placed = callback; });
    const props = render({ cards: hidden ? graphCards(false, [], [], [file("other.png")]) : [], treeKey: "before",
      onImportFiles: imported, importDir: "assets/CH/매튜" });
    const board = host.querySelector(".agv")!;
    fileDrag(board, "dragover"); expect(host.querySelector(".agv-file-drop-ghost")).not.toBeNull();
    const world = host.querySelector<HTMLElement>(".agv-world")!.style.transform;
    const numbers = world.match(/-?[\d.]+/g)!.map(Number);
    const point = { x: (340 - numbers[0]) / numbers[2], y: (260 - numbers[1]) / numbers[2] };
    fileDrag(board, "drop"); expect(imported).toHaveBeenCalledTimes(1);
    const finalPath = "assets/CH/매튜/same_7.png";
    await act(async () => { placed([{ path: finalPath, index: 0 }]); });
    const updated = { ...props, cards: graphCards(false, [], [], [file(finalPath), file("same_2.png")]), treeKey: "after" };
    act(() => root.render(<AssetGraphView {...updated} />));
    const item = host.querySelector<HTMLElement>(`[data-graph-card="${finalPath}"]`)!;
    expect(parseFloat(item.style.left) + 85).toBeCloseTo(point.x);
    expect(parseFloat(item.style.top) + 49).toBeCloseTo(point.y);
    expect(item.classList.contains("fresh")).toBe(true);
    if (!hidden) expect(host.querySelector('[data-graph-card="same_2.png"]')?.classList.contains("fresh")).toBe(false);
    // Save on unmount; the final path alone is pinned, including the empty-graph case.
    act(() => root.unmount()); root = createRoot(host);
    expect(Object.keys(readGraphPlace(props.store, props.place).pins)).toContain(finalPath);
    expect(readGraphPlace(props.store, props.place).pins["same_2.png"]).toBeUndefined();
  });

  it("빈 트리에서 처음 로딩되거나 프로젝트를 바꿔 채운 카드는 NEW가 아니다", () => {
    const props = render({ cards: [], treeKey: "loading" });
    const filled = graphCards(false, [], [], matthew);
    act(() => root.render(<AssetGraphView {...props} cards={filled} treeKey="loaded" />));
    expect(host.querySelectorAll(".agv-card.fresh")).toHaveLength(0);
    act(() => root.render(<AssetGraphView {...props} project="Q" place="Q" cards={[]} treeKey="switching" />));
    act(() => root.render(<AssetGraphView {...props} project="Q" place="Q" cards={graphCards(false, [], [], [file("Q/one.png")])} treeKey="Q-loaded" />));
    expect(host.querySelectorAll(".agv-card.fresh")).toHaveLength(0);
  });

  it("화면을 떠난 뒤 도착한 보관 응답은 다른 그래프에 자리를 붙이지 않는다", async () => {
    let placed!: NonNullable<Parameters<NonNullable<AssetGraphViewProps["onImportFiles"]>>[2]>;
    const props = render({ onImportFiles: async (_files, _dir, callback) => { placed = callback!; } });
    fileDrag(host.querySelector(".agv")!, "drop");
    act(() => root.render(<AssetGraphView key="other" {...props} place="other-place" />));
    await act(async () => { placed([{ path: "late.png", index: 0 }]); });
    act(() => root.unmount()); root = createRoot(host);
    expect(readGraphPlace(props.store, "other-place").pins["late.png"]).toBeUndefined();
  });

  it("400장 넘으면 그리지 않고 안내", () => {
    const many = Array.from({ length: 401 }, (_, index) => file(`assets/CLIP/c${index}.png`));
    render({ cards: graphCards(false, [], [], many) });
    expect(host.querySelector("[data-graph-card]")).toBeNull();
    expect(host.querySelector(".agv-empty-card")?.textContent).toContain("401");
  });
});
