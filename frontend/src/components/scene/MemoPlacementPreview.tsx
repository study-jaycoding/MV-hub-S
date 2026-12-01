import { useLayoutEffect, useRef } from "react";
import type { SceneObjectToolbarProps } from "./SceneObjectToolbar";

export function MemoPlacementPreview({ enabled, color, boardRef, canvasRef, cameraSource }: Pick<SceneObjectToolbarProps, "boardRef" | "canvasRef" | "cameraSource"> & { enabled: boolean; color: string }) {
  const previewRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const board = boardRef.current, el = previewRef.current;
    if (!board || !el || !enabled) return;
    let point: { x: number; y: number } | null = null, frame = 0, until = 0;
    const place = () => {
      if (!point) { if (!el.hidden) el.hidden = true; return; }
      let { z } = cameraSource.getSnapshot();
      if (until > performance.now() && canvasRef.current) {
        const values = getComputedStyle(canvasRef.current).transform.match(/^matrix\(([^)]+)\)$/)?.[1].split(",").map(Number);
        if (values?.length === 6 && values.every(Number.isFinite)) z = values[0];
      }
      const box = board.getBoundingClientRect();
      const transform = `translate(${point.x - box.left}px, ${point.y - box.top}px) scale(${z})`;
      if (el.style.transform !== transform) el.style.transform = transform;
      if (el.hidden) el.hidden = false;
    };
    const move = (event: MouseEvent) => {
      const target = event.target as HTMLElement;
      point = target === board || target.closest(".scene-canvas, .scene-grid") ? { x: event.clientX, y: event.clientY } : null;
      place();
    };
    const leave = () => { point = null; place(); };
    const tick = () => { frame = 0; place(); if (performance.now() < until) frame = requestAnimationFrame(tick); };
    const off = cameraSource.subscribe(ms => {
      cancelAnimationFrame(frame); until = ms > 0 ? performance.now() + ms : 0;
      place(); if (ms > 0) frame = requestAnimationFrame(tick);
    });
    // 포인터·카메라는 종이 한 장만 옮겨 카드 전체의 React 렌더를 건드리지 않는다.
    board.addEventListener("mousemove", move); board.addEventListener("mouseleave", leave);
    return () => { off(); cancelAnimationFrame(frame); board.removeEventListener("mousemove", move); board.removeEventListener("mouseleave", leave); el.hidden = true; };
  }, [enabled, boardRef, canvasRef, cameraSource]);
  return <div ref={previewRef} className="scene-memo-preview" hidden aria-hidden="true" style={{ background: color }} />;
}
