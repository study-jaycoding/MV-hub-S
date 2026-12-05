import { useLayoutEffect, useRef, type RefObject } from "react";
import type { SceneObjectToolbarProps } from "./SceneObjectToolbar";

let nextScope = 0;
export function DrawOverlay({ canvasRef, cameraSource, pathRef, enabled }: Pick<SceneObjectToolbarProps, "canvasRef" | "cameraSource"> & { pathRef: RefObject<SVGPathElement>; enabled: boolean }) {
  const groupRef = useRef<SVGGElement>(null);
  useLayoutEffect(() => {
    const canvas = canvasRef.current;
    if (!enabled || !canvas) return;
    const scope = `s${++nextScope}`;
    canvas.dataset.strokeScope = scope;
    const style = canvas.ownerDocument.createElement("style");
    style.dataset.sceneStrokeScale = scope;
    canvas.ownerDocument.head.append(style);
    let last = "";
    let frame = 0, until = 0;
    const place = () => {
      const group = groupRef.current;
      if (!group) return;
      let { x, y, z } = cameraSource.getSnapshot();
      if (performance.now() < until && canvasRef.current) {
        const matrix = getComputedStyle(canvasRef.current).transform.match(/^matrix\(([^)]+)\)$/)?.[1].split(",").map(Number);
        if (matrix?.length === 6 && matrix.every(Number.isFinite)) [z, , , , x, y] = matrix;
      }
      if (!(z > 0)) return;
      // 배율은 한 번 읽고 선의 잡는 띠만 고른다 — 선마다 읽기·쓰기를 번갈아 하지 않는다.
      const text = `[data-stroke-scope="${scope}"] .scene-stroke-hit{stroke-width:max(var(--scene-stroke-width),${10 / z}px)}`;
      if (last !== text) { last = text; style.textContent = text; }
      const transform = `translate(${x} ${y}) scale(${z})`;
      if (group.getAttribute("transform") !== transform) group.setAttribute("transform", transform);
    };
    const tick = () => { frame = 0; place(); if (performance.now() < until) frame = requestAnimationFrame(tick); };
    const off = cameraSource.subscribe(ms => { cancelAnimationFrame(frame); until = ms > 0 ? performance.now() + ms : 0; place(); if (ms > 0) frame = requestAnimationFrame(tick); });
    place();
    return () => { off(); cancelAnimationFrame(frame); style.remove(); if (canvas.dataset.strokeScope === scope) delete canvas.dataset.strokeScope; };
  }, [canvasRef, cameraSource, enabled]);
  return <svg className="scene-draw-overlay" aria-hidden="true"><g ref={groupRef}><path ref={pathRef} fill="none" strokeLinecap="round" strokeLinejoin="round" /></g></svg>;
}
