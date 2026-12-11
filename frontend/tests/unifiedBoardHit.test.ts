import { expect, it } from "vitest";
import { unifiedPorts, unifiedTargetAt, type UnifiedTarget } from "../src/lib/unifiedBoardGeometry";
import type { SceneCard } from "../src/lib/scenes";
import { comfyInputPorts } from "../src/lib/sceneEdges";
import { v3Fixture } from "./comfyDynamicFixture";
import { comfyDisplayMetadataFor } from "../src/lib/comfyDisplayMetadata";

const box: UnifiedTarget = { id: "a", x: 100, y: 100, w: 200, h: 100, z: 0, scale: 1, ports: [], tableSelected: false, resizable: true, locked: false };
const laneDelta = (lane: string) => ({ model: -30, ref: -10, text: 10, set: 30 })[lane] ?? 0;
it.each(["text", "list", "generation", "comfy"])("U5 %s without Comfy config has identical ports without metadata lookup", kind => {
  const card = { id: "a", kind, h: 130 } as SceneCard;
  expect(comfyDisplayMetadataFor(undefined)).toEqual({});
  expect(unifiedPorts(card, box, 1, 24, laneDelta)).toEqual(unifiedPorts(card, box, 1, 24, laneDelta, comfyDisplayMetadataFor(undefined)));
});
it.each(["model", "ref", "text", "set"])("GPU 입력 역할 %s와 바깥 포트", lane => {
  const ports = unifiedPorts({ id: "a", kind: "generation" } as SceneCard, box, 1, 24, laneDelta);
  expect(unifiedTargetAt([{ ...box, ports }], 76, 150 + laneDelta(lane))).toMatchObject({ id: "a", part: "in", role: lane });
  expect(unifiedTargetAt([{ ...box, ports }], 324, 150)).toEqual({ id: "a", part: "out" });
});
it.each(["n", "ne", "e", "se", "s", "sw", "w", "nw"])("차가운 선택 표의 %s 손잡이를 일반 크기 조절로 보내지 않는다", handle => {
  const x = box.x + box.w * (handle.includes("w") ? 0 : handle.includes("e") ? 1 : .5);
  const y = box.y + box.h * (handle.includes("n") ? 0 : handle.includes("s") ? 1 : .5);
  expect(unifiedTargetAt([{ ...box, tableSelected: true, resizable: false }], x, y)).toEqual({ id: "a", part: "table-resize", handle });
  expect(unifiedTargetAt([{ ...box, tableSelected: true, locked: true }], x, y)).toBeNull();
});
it("겹친 앞 카드가 뒤 카드의 포트·손잡이를 가리며 현재 쌓임 순서를 따른다", () => {
  const ports = [{ part: "out" as const, x: 324, y: 150 }];
  const front = { ...box, id: "front", x: 300, z: 1, resizable: false };
  expect(unifiedTargetAt([{ ...box, ports }, front], 324, 150, "front")).toEqual({ id: "front", part: "card" });
  expect(unifiedTargetAt([{ ...box, ports, z: 2 }, front], 324, 150, "front")).toEqual({ id: "a", part: "out" });
});
it("리뷰 2: 잠긴 카드 몸통은 막되 바깥 포트는 건너뛰어 뒤 카드를 찾는다", () => {
  const locked = { ...box, z: 2, locked: true, ports: [{ part: "out" as const, x: 324, y: 150 }] };
  const back = { ...box, id: "back", x: 300, z: 1, resizable: false };
  expect(unifiedTargetAt([locked, back], 324, 150, "back")).toEqual({ id: "back", part: "card" });
  expect(unifiedTargetAt([locked, back], 290, 150, "a")).toBeNull();
});
it("Comfy의 입력 키는 문자열을 손실 없이 운반한다", () => {
  const ports = [{ part: "in" as const, x: 76, y: 150, role: "ref" as const, comfyInput: "12|image" }];
  expect(unifiedTargetAt([{ ...box, ports }], 76, 150)).toEqual({ id: "a", part: "in", role: "ref", comfyInput: "12|image" });
});
it("동적 Comfy 실제 입력 노드 키·역할·메타데이터를 DOM 포트와 맞춘다", () => {
  const f = v3Fixture();
  const ports = unifiedPorts(f.card, box, 1, 24, laneDelta, f.metadata).filter(port => port.part === "in");
  expect(ports.map(port => [port.comfyInput, port.role])).toEqual(comfyInputPorts(f.card.comfyCfg, f.metadata).map(port => [port.key, port.lane]));
  for (const port of ports) expect(unifiedTargetAt([{ ...box, ports }], port.x, port.y)).toMatchObject({ part: "in", comfyInput: port.comfyInput, role: port.role });
});
it.each(["view", "render", "output"] as const)("%s의 입력 포트도 카드 밖에 있다", kind => {
  const ports = unifiedPorts({ id: "a", kind } as SceneCard, box, 1, 24, laneDelta);
  expect(unifiedTargetAt([{ ...box, ports }], 76, 150)?.part).toBe("in");
});
it("배율·실측 높이·현재 이동 좌표를 포트와 손잡이가 함께 쓴다", () => {
  const moved = { ...box, x: 600, y: 300, w: 400, h: 260, scale: 2 };
  const ports = unifiedPorts({ id: "a", kind: "text" } as SceneCard, moved, 2, 24, laneDelta);
  expect(unifiedTargetAt([{ ...moved, ports }], 1048, 430)).toEqual({ id: "a", part: "out" });
  expect(unifiedTargetAt([{ ...moved, ports }], 990, 550, "a")).toEqual({ id: "a", part: "resize" });
  expect(unifiedTargetAt([{ ...moved, ports }], 324, 150)).toBeNull();
});
