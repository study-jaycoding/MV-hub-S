import { useLayoutEffect, useRef, type RefObject } from "react";
import type { SceneObjectToolbarProps } from "./SceneObjectToolbar";

export function DrawOverlay({ canvasRef, cameraSource, pathRef }: Pick<SceneObjectToolbarProps, "canvasRef" | "cameraSource"> & { pathRef: RefObject<SVGPathElement> }) {
  const groupRef = useRef<SVGGElement>(null);
  useLayoutEffect(() => {
    let frame = 0, until = 0;
    const place = () => {
      const group = groupRef.current;
      if (!group) return;
      let { x, y, z } = cameraSource.getSnapshot();
      if (performance.now() < until && canvasRef.current) {
        const matrix = getComputedStyle(canvasRef.current).transform.match(/^matrix\(([^)]+)\)$/)?.[1].split(",").map(Number);
        if (matrix?.length === 6 && matrix.every(Number.isFinite)) [z, , , , x, y] = matrix;
      }
      const transform = `translate(${x} ${y}) scale(${z})`;
      if (group.getAttribute("transform") !== transform) group.setAttribute("transform", transform);
    };
    const tick = () => { frame = 0; place(); if (performance.now() < until) frame = requestAnimationFrame(tick); };
    const off = cameraSource.subscribe(ms => { cancelAnimationFrame(frame); until = ms > 0 ? performance.now() + ms : 0; place(); if (ms > 0) frame = requestAnimationFrame(tick); });
    place();
    return () => { off(); cancelAnimationFrame(frame); };
  }, [canvasRef, cameraSource]);
  return <svg className="scene-draw-overlay" aria-hidden="true"><g ref={groupRef}><path ref={pathRef} fill="none" strokeLinecap="round" strokeLinejoin="round" /></g></svg>;
}
