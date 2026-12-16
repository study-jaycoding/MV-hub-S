import { describe, expect, it } from "vitest";
import { layoutGraph, type GraphForces } from "../src/components/assets/graph/assetGraphLayout";
import { layoutGraph as head } from "./fixtures/assetGraphLayoutHead";
import { graphCards, keywordModel, tagModel, groupModel, type GraphGroupBy } from "../src/components/assets/graph/assetGraphModel";
import type { AssetMeta } from "../src/types";

const forces: GraphForces[] = [
  { center: .5, repel: 10, linkStrength: 1, linkDistance: 250 },
  { center: 0, repel: 0, linkStrength: 0, linkDistance: 30 },
  { center: 1, repel: 20, linkStrength: .4, linkDistance: 500 },
];
function modelOf(n: number, by: GraphGroupBy) {
  const cards = graphCards(false, [], [], Array.from({ length: n }, (_, i) => ({
    path: `root/${i}`, name: i % 7 ? `word${i % 6}_part${i % 3}_${i}.jpg` : `${i}.jpg`, type: "image" as const,
  })));
  if (by === "keyword") return keywordModel(cards, ["root"], 0);
  if (by === "tag") return tagModel(cards, Object.fromEntries(cards.map((c, i) => [c.id, { tags: i % 7 ? [`tag${i % 6}`, `tag${i % 3}`] : [] } as AssetMeta])));
  return groupModel(cards, Array.from({ length: 6 }, (_, i) => ({ id: `${i}`, name: `group${i}`, color: "#abcdef" })),
    Object.fromEntries(cards.filter((_, i) => i % 7).map((c, i) => [c.id, `${i % 6}`])));
}
const opts = { card: { w: 170, h: 98 }, center: { w: 90, h: 34 }, anchor: () => ({ w: 80, h: 30 }), aspect: 1.45, forces: forces[0] };
describe("layout-same: unrounded HEAD comparison", () => {
  for (const by of ["keyword", "tag"] as const) it(`2000 cards, many ${by} anchors and a released pin remain exactly HEAD`, () => {
    const cards = graphCards(false, [], [], Array.from({ length: 2000 }, (_, i) => ({
      path: `large/${i}`, name: `word${i % 55}_part${i % 7}_${i}.jpg`, type: "image" as const,
    })));
    const model = by === "keyword" ? keywordModel(cards, ["large"], 0) : tagModel(cards,
      Object.fromEntries(cards.map((c, i) => [c.id, { tags: [`tag${i % 48}`] } as AssetMeta])));
    const input = { ...opts, pins: { "large/0": { x: -182.00000000000003, y: 182 }, "large/1": { x: 500, y: -500 } } };
    expect(layoutGraph(model, by, input)).toEqual(head(model, by, input));
  }, 60000);
  it("force-on large fixed solids retain the exact HEAD result", () => {
    const model = modelOf(1, "keyword");
    const input = { ...opts, center: { w: 1000000, h: 1000000 },
      hold: { cards: {}, anchors: { [model.anchors[0].id]: { x: 0, y: 0 } } } };
    expect(layoutGraph(model, "keyword", input)).toEqual(head(model, "keyword", input));
  }, 60000);
  it("distant pins sharing the old numeric cell key keep HEAD pair visit order", () => {
    const model = modelOf(60, "keyword");
    const input = { ...opts, hold: { cards: { "root/0": { x: -182, y: 182 * 100003 }, "root/1": { x: 0, y: 0 } }, anchors: {} } };
    expect(layoutGraph(model, "keyword", input)).toEqual(head(model, "keyword", input));
  });
  for (const n of [60, 400, 1000]) for (const by of ["keyword", "tag", "group"] as const)
    for (const still of [false, true]) for (const pin of ["none", "spread", "overlap"] as const) for (const [fi, force] of forces.entries()) {
      it(`${n}/${by}/still=${still}/${pin}/forces=${fi}`, () => {
        const model = modelOf(n, by);
        const pins = pin === "none" ? {} : Object.fromEntries(model.cards.filter((_, i) => i % 17 === 0).map((c, i) =>
          [c.id, pin === "overlap" ? { x: -182, y: -182 } : { x: i * 301 - 600, y: i * -199 }]));
        const input = { ...opts, still, forces: force, pins };
        expect(layoutGraph(model, by, input)).toEqual(head(model, by, input));
      }, 60000);
    }
  for (const still of [false, true]) it(`negative boundaries, large solids and hold (${still})`, () => {
    const model = modelOf(60, "tag");
    const input = { ...opts, still, center: { w: 900, h: 700 }, anchor: () => ({ w: 600, h: 440 }),
      pins: { "root/2": { x: -912, y: -912 }, "root/3": { x: -912.000001, y: -911.999999 } },
      anchorPins: { [model.anchors[0].id]: { x: -1824, y: -912 } },
      hold: { cards: { "root/0": { x: -700, y: 0 } }, anchors: { [model.anchors[1].id]: { x: 700, y: -900 } } } };
    expect(layoutGraph(model, "tag", input)).toEqual(head(model, "tag", input));
  });
  it("still expansion exhaustion preserves the last attempted position", () => {
    const model = modelOf(1, "keyword");
    const input = { ...opts, still: true, center: { w: 100000, h: 100000 }, hold: { cards: {}, anchors: { [model.anchors[0].id]: { x: 0, y: 0 } } } };
    expect(layoutGraph(model, "keyword", input)).toEqual(head(model, "keyword", input));
  }, 60000);
});

it("records optimized 2000/5000 timings (no performance assertion)", () => {
  for (const n of [2000, 5000]) for (const [by, still] of [["keyword", false], ["keyword", true], ["tag", false]] as const) {
    const start = performance.now();
    const result = layoutGraph(modelOf(n, by), by, { ...opts, still });
    console.info(`layout ${n} ${by} still=${still}: ${(performance.now() - start).toFixed(1)}ms`);
    expect(result.cards.size).toBe(n);
  }
}, 60000);
