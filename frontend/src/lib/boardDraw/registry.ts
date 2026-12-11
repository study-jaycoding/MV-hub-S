import type { BoardBuildContext } from "../boardCanvasDraw";
import type { SceneCard } from "../scenes";
import type { BoardKindRegistration } from "./define";
export { defineBoardKind, type BoardKindRegistration } from "./define";
import { memo } from "./memo";
import { stroke } from "./stroke";
import { table } from "./table";
import { view } from "./view";
import { page } from "./page";
import { render } from "./render";
import { input, output } from "./io";
import { comfy } from "./comfy";

const legacyKinds = new Set(["reference", "list", "text", "model", "generation", "head", "set"]);
const kinds = new Set(legacyKinds);
export const BOARD_KINDS: ReadonlySet<string> = kinds;
const modules = new Map<string, BoardKindRegistration>();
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
registerBoardKind(view);
registerBoardKind(page);
registerBoardKind(render);
registerBoardKind(input);
registerBoardKind(output);
registerBoardKind(comfy);
