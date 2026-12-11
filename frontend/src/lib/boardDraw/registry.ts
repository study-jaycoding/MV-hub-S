import type { BoardBuildContext } from "../boardCanvasDraw";
import type { SceneCard } from "../scenes";
import type { BoardBox, BoardKindModule, RegisteredBoardItem } from "./types";
import { memo } from "./memo";
import { stroke } from "./stroke";
import { table } from "./table";

const legacyKinds = new Set(["reference", "list", "text", "model", "generation", "head", "set"]);
const kinds = new Set(legacyKinds);
export const BOARD_KINDS: ReadonlySet<string> = kinds;
export interface BoardKindRegistration {
  kind: SceneCard["kind"];
  build: (card: SceneCard, box: BoardBox, context: BoardBuildContext) => RegisteredBoardItem | null;
  measurement?: BoardKindModule<never>["measurement"];
  requiresDom?: BoardKindModule<never>["requiresDom"];
}
const modules = new Map<string, BoardKindRegistration>();

/** 자료형은 종류 파일 안에서 지키고, 공통 경로에는 그리기·열쇠·규칙만 넘긴다. */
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
/** 아래 등록 목록에 한 줄 추가한다. 반환값은 격리 시험에서 등록을 되돌릴 때 쓴다. */
export function registerBoardKind(module: BoardKindRegistration): () => void {
  if (kinds.has(module.kind)) throw new Error(`이미 등록한 GPU 종류: ${module.kind}`);
  modules.set(module.kind, module);
  kinds.add(module.kind);
  return () => { if (modules.get(module.kind) === module) { modules.delete(module.kind); kinds.delete(module.kind); } };
}
export const boardKind = (kind: string): BoardKindRegistration | undefined => modules.get(kind);
/** 새 종류는 읽기 본문 없이 투명 덧판만 쓴다. 기존 7종의 읽기 본문은 그대로다. */
export const boardHasReadBody = (kind: string): boolean => legacyKinds.has(kind);
export const boardRequiresDom = (card: SceneCard, context: BoardBuildContext): boolean =>
  modules.get(card.kind)?.requiresDom?.(card, context) ?? false;
export const boardMeasureSignature = (card: SceneCard, context: BoardBuildContext): string | null =>
  modules.get(card.kind)?.measurement?.(card, context) ?? null;

registerBoardKind(memo);
registerBoardKind(stroke);
registerBoardKind(table);
