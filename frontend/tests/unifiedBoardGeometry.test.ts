import { expect, it } from "vitest";
import { unifiedEdgesAt } from "../src/lib/unifiedBoardGeometry";
import { flattenPath } from "../src/features/canvas/gpu/gpuScene";
import { edgePathMerged } from "../src/lib/sceneEdges";

it("자르기는 겹친 선 전부, 다시 잇기는 같은 순서의 마지막 선을 찾는다", () => {
  const lines = ["first", "last"].map(id => ({ id, points: flattenPath("M 0 0 C 50 0 50 100 100 100") }));
  expect(unifiedEdgesAt(lines, 50, 50)).toEqual(["first", "last"]);
  expect(unifiedEdgesAt(lines, 0, 100)).toEqual([]);
});
it.each([false, true].flatMap(a => [false, true].map(b => [a, b] as const)))("합쳐진 선의 실제 GPU 궤적을 사용한다(%s/%s)", (a, b) => {
  const points = flattenPath(edgePathMerged(400, 50, 100, 350, a, b));
  for (let i = 0; i < points.length; i += 2) expect(unifiedEdgesAt([{ id: "edge", points }], points[i], points[i + 1])).toEqual(["edge"]);
});
it("선이 움직인 뒤 이전 위치를 잡지 않으며 DOM의 16px 잡는 띠를 유지한다", () => {
  const lines = [{ id: "moved", points: [100, 100, 200, 100] }];
  expect(unifiedEdgesAt(lines, 150, 108)).toEqual(["moved"]);
  expect(unifiedEdgesAt(lines, 150, 108.01)).toEqual([]);
  expect(unifiedEdgesAt(lines, 50, 0)).toEqual([]);
  expect(unifiedEdgesAt([{ id: "point", points: [100, 100, 100, 100] }], 100, 100)).toEqual(["point"]);
});
