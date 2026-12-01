import { useLayoutEffect, useRef, type RefObject } from "react";
import type { SceneCamera } from "./sceneViewport";

type CameraSource = { subscribe: (listener: (ms: number) => void) => () => void; getSnapshot: () => SceneCamera };

/** 이름표와 테두리 적중 띠를 역배율로 보정해 팬에는 쓰지 않고, 맞춤 전환 동안 실제 배율을 따른다. */
export function useSceneGroupLabelScale(canvasRef: RefObject<HTMLDivElement>, cameraSource: CameraSource, enabled = true) {
  const labels = useRef(new Map<string, HTMLDivElement>());
  const frames = useRef(new Map<string, HTMLDivElement>());
  const placeRef = useRef<(force?: boolean) => void>(() => {});
  useLayoutEffect(() => {
    if (!enabled) return;
    let frame = 0, until = 0, lastZoom = NaN;
    const place = (force = false) => {
      let { z } = cameraSource.getSnapshot();
      if (until > performance.now() && canvasRef.current) {
        const values = getComputedStyle(canvasRef.current).transform.match(/^matrix\(([^)]+)\)$/)?.[1].split(",").map(Number);
        if (values?.length === 6 && values.every(Number.isFinite)) z = values[0];
      }
      if (!(z > 0) || (!force && z === lastZoom)) return;
      lastZoom = z;
      // 높이 24px와 틀 위 간격 4px를 함께 보정해야 이름표 아래가 틀에 붙는다.
      const transform = `translateY(${-28 / z}px) scale(${1 / z})`;
      for (const label of labels.current.values()) {
        if (label.style.transform !== transform) label.style.transform = transform;
      }
      const edgeHalf = `${12 / z}px`;
      for (const group of frames.current.values()) {
        if (group.style.getPropertyValue("--scene-group-edge-half") !== edgeHalf) group.style.setProperty("--scene-group-edge-half", edgeHalf);
      }
    };
    const tick = () => {
      frame = 0; place();
      if (performance.now() < until) frame = requestAnimationFrame(tick);
    };
    const off = cameraSource.subscribe(ms => {
      cancelAnimationFrame(frame); frame = 0;
      until = ms > 0 ? performance.now() + ms : 0;
      place();
      if (ms > 0) frame = requestAnimationFrame(tick);
    });
    placeRef.current = place; place(true);
    return () => { off(); cancelAnimationFrame(frame); placeRef.current = () => {}; };
  }, [canvasRef, cameraSource, enabled]);
  useLayoutEffect(() => { placeRef.current(true); });
  return { labels, frames };
}
