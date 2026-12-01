import { memo, type CSSProperties } from "react";
import type { SceneCard } from "../../../lib/scenes";
import { normalizeStrokeCard, strokeGeometry } from "../../../lib/sceneStroke";

export const StrokeCard = memo(function StrokeCard({ card }: { card: SceneCard }) {
  let safe: ReturnType<typeof normalizeStrokeCard> | null = null;
  try { safe = normalizeStrokeCard(card); } catch { /* 공책의 손상 원문은 저장하지 않고 표시만 건너뛴다. */ }
  const width = safe?.stroke.width ?? 2;
  if (!safe) return null;
  const { path } = strokeGeometry(safe);
  return <svg className="scene-stroke-svg" width={safe.w} height={safe.h} viewBox={`0 0 ${safe.w} ${safe.h}`}>
    <path d={path} fill="none" stroke={safe.color} strokeWidth={width} strokeLinecap="round" strokeLinejoin="round" />
    <path style={{ "--scene-stroke-width": `${width}px` } as CSSProperties} className="scene-stroke-hit" d={path} fill="none" stroke="transparent" strokeLinecap="round" strokeLinejoin="round" />
  </svg>;
});
