import type { BoardBuildContext } from "../boardCanvasDraw";
import type { SceneCard } from "../scenes";
import type { BoardBox, BoardKindModule, RegisteredBoardItem } from "./types";

export interface BoardKindRegistration {
  kind: SceneCard["kind"];
  build: (card: SceneCard, box: BoardBox, context: BoardBuildContext) => RegisteredBoardItem | null;
  measurement?: BoardKindModule<never>["measurement"];
  requiresDom?: BoardKindModule<never>["requiresDom"];
}

/** 등록부와 종류 파일이 서로 불러오지 않게 정의 함수만 분리한다. 공개 계약은 registry에서도 그대로 내보낸다. */
export function defineBoardKind<T>(module: BoardKindModule<T>): BoardKindRegistration {
  return {
    kind: module.kind, measurement: module.measurement, requiresDom: module.requiresDom,
    build(card, box, context) {
      const data = module.build(card, box, context);
      if (data === null) return null;
      return { ...box, kind: "registered", cardKind: module.kind,
        appearance: module.appearance(data), sources: module.sources(data), rules: module.rules(data),
        paint: (g, at, imageOf) => module.draw(g, data, at, imageOf) };
    },
  };
}
