import type { ReactNode } from "react";
import type { BoardBuildContext } from "../../../lib/boardCanvasDraw";
import type { SceneCard } from "../../../lib/scenes";
import type { GpuMeasureItem } from "./GpuMeasure";
import { memoMeasure } from "./memoMeasure";
import { tableMeasure } from "./tableMeasure";
import { inputMeasure, outputMeasure } from "./gpuIoMeasure";
import { comfyMeasure } from "./comfyMeasure";

export interface GpuMeasureContext {
  build: BoardBuildContext;
  widthOf: (card: SceneCard) => number;
  legacySig: (card: SceneCard) => string;
  kindSig: (card: SceneCard) => string | null;
  legacyNode: (card: SceneCard) => ReactNode;
}
export interface GpuMeasureModule {
  kind: SceneCard["kind"];
  autoWidth?: boolean;
  create: (card: SceneCard, context: GpuMeasureContext) => Omit<GpuMeasureItem, "id" | "sig">;
}
const modules = new Map<string, GpuMeasureModule>();
export function registerGpuMeasure(module: GpuMeasureModule): () => void {
  if (modules.has(module.kind)) throw new Error(`이미 등록한 GPU 측정: ${module.kind}`);
  modules.set(module.kind, module);
  return () => { if (modules.get(module.kind) === module) modules.delete(module.kind); };
}
export function gpuMeasureSignature(card: SceneCard, context: GpuMeasureContext): string | null {
  if (!modules.has(card.kind)) return null;
  if (card.kind === "reference" || card.kind === "head") return context.legacySig(card);
  const sig = context.kindSig(card);
  return sig == null ? null : JSON.stringify([sig, context.widthOf(card), context.build.fill, context.build.workspaceId]);
}
export function createGpuMeasureItem(card: SceneCard, context: GpuMeasureContext): GpuMeasureItem | null {
  const sig = gpuMeasureSignature(card, context);
  const module = modules.get(card.kind);
  return sig === null || !module ? null : { ...module.create(card, context), id: card.id, sig };
}
export const gpuMeasuresWidth = (kind: string): boolean => modules.get(kind)?.autoWidth ?? false;

// 기존 본문은 SceneBoard 가 넘긴다. 공개 api 를 통해 무거운 카드 컴포넌트를 미리 불러오지 않는다.
registerGpuMeasure({ kind: "reference", create: (card, ctx) => ({ className: "scene-card-ref", width: ctx.widthOf(card), node: ctx.legacyNode(card) }) });
registerGpuMeasure({ kind: "head", autoWidth: true, create: (card, ctx) => ({ className: "scene-card-head", node: ctx.legacyNode(card) }) });
registerGpuMeasure(memoMeasure);
registerGpuMeasure(tableMeasure);
registerGpuMeasure(inputMeasure);
registerGpuMeasure(outputMeasure);
registerGpuMeasure(comfyMeasure);
