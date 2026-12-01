import { useLayoutEffect, useRef, type RefObject } from "react";
import type { SceneCamera } from "./sceneViewport";

type CameraSource = { subscribe: (listener: (ms: number) => void) => () => void; getSnapshot: () => SceneCamera };

/** 이름표 화면 배율 — 줌을 따라 커지고 작아지되 0.75~1.5 로 묶는다(그 사이는 캔버스와 같이 → 선명). Jay 12-01: 늘 같은 크기면 당길 때 작고 흐리고 멀리서 너무 잘 보였다. */
export const groupLabelFactor = (z: number) => Math.min(1.5, Math.max(0.75, z));
/** 멀리서는 흐려지다 사라진다 — 줌 0.4 이상 다 보임, 0.25 이하 안 보임 */
export const groupLabelOpacity = (z: number) => Math.min(1, Math.max(0, (z - 0.25) / 0.15));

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
      // 높이 24px와 틀 위 간격 4px를 같은 배율로 — 이름표 아래가 틀에 붙는다.
      const f = groupLabelFactor(z), opacity = groupLabelOpacity(z);
      const transform = `translateY(${-28 * f / z}px) scale(${f / z})`;
      const rounded = Math.round(opacity * 100) / 100;
      for (const label of labels.current.values()) {
        if (label.style.transform !== transform) label.style.transform = transform;
        // 이름 편집 중(입력칸이 든 이름표)은 멀리서도 다 보인다 — 숨기면 입력칸까지 사라졌다(Codex 리뷰). 편집이 끝나면 다음 그리기의 place(true) 가 다시 맞춘다.
        const editing = !!label.querySelector("input");
        const alpha = editing || rounded >= 1 ? "" : String(rounded), hidden = !editing && rounded <= 0 ? "hidden" : "";
        if (label.style.opacity !== alpha) label.style.opacity = alpha;
        if (label.style.visibility !== hidden) label.style.visibility = hidden; // 안 보이면(반올림 0) 누를 수도 없다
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
