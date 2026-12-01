import { memo, useLayoutEffect, useRef } from "react";
import type { SceneCard } from "../../../lib/scenes";
import { normalizeStrokeCard, strokeGeometry } from "../../../lib/sceneStroke";
import type { SceneObjectToolbarProps } from "../SceneObjectToolbar";

export const StrokeCard = memo(function StrokeCard({ card, cameraSource, canvasRef }: { card: SceneCard } & Pick<SceneObjectToolbarProps, "cameraSource" | "canvasRef">) {
  const hitRef = useRef<SVGPathElement>(null);
  let safe: ReturnType<typeof normalizeStrokeCard> | null = null;
  try { safe = normalizeStrokeCard(card); } catch { /* 공책의 손상 원문은 저장하지 않고 표시만 건너뛴다. */ }
  const width = safe?.stroke.width ?? 2;
  useLayoutEffect(() => {
    let frame = 0, until = 0;
    const place = () => {
      const hit = hitRef.current;
      if (!hit) return;
      let { z } = cameraSource.getSnapshot();
      if (performance.now() < until && canvasRef.current) {
        const matrix = getComputedStyle(canvasRef.current).transform.match(/^matrix\(([^)]+)\)$/)?.[1].split(",").map(Number);
        if (matrix?.length === 6 && matrix.every(Number.isFinite)) z = matrix[0];
      }
      const value = String(Math.max(width, 10 / z));
      if (hit.getAttribute("stroke-width") !== value) hit.setAttribute("stroke-width", value);
    };
    const tick = () => { frame = 0; place(); if (performance.now() < until) frame = requestAnimationFrame(tick); };
    const off = cameraSource.subscribe(ms => { cancelAnimationFrame(frame); until = ms > 0 ? performance.now() + ms : 0; place(); if (ms > 0) frame = requestAnimationFrame(tick); });
    place(); return () => { off(); cancelAnimationFrame(frame); };
  }, [width, cameraSource, canvasRef]);
  if (!safe) return null;
  const { path } = strokeGeometry(safe);
  return <svg className="scene-stroke-svg" width={safe.w} height={safe.h} viewBox={`0 0 ${safe.w} ${safe.h}`}>
    <path d={path} fill="none" stroke={safe.color} strokeWidth={width} strokeLinecap="round" strokeLinejoin="round" />
    <path ref={hitRef} className="scene-stroke-hit" d={path} fill="none" stroke="transparent" strokeLinecap="round" strokeLinejoin="round" />
  </svg>;
});
