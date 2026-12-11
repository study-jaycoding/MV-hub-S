import type { BoardKindModule } from "./types";
import type { BoardKindRegistration } from "./registry";

/** 등록부를 불러오지 않고 종류를 만든다. 등록부가 종류를 가져올 때 순환하지 않게 한다. */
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
