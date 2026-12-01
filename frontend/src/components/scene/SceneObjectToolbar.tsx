import { useLayoutEffect, useRef } from "react";
import type { ReactNode, RefObject } from "react";
import type { SceneCamera, SceneWorldRect } from "../../lib/sceneViewport";

export interface SceneObjectToolbarProps {
  box: SceneWorldRect;
  boardRef: RefObject<HTMLDivElement>;
  canvasRef: RefObject<HTMLDivElement>;
  cameraSource: { subscribe: (listener: (transitionMs: number) => void) => () => void; getSnapshot: () => SceneCamera };
  target: "group" | "comfy" | "head" | "memo" | "table" | "stroke";
  headerHeight: number;
  headerScreenHeight?: number | ((zoom: number) => number); // 함수면 지금 배율로(그룹 이름표가 줌을 따라 커진다)
  children: ReactNode;
}

/** 액션은 화면 크기로 두고, 맞춤 전환 중에만 실제 캔버스의 보간된 자리를 따라간다. */
export function SceneObjectToolbar({ box, boardRef, canvasRef, cameraSource, target, headerHeight, headerScreenHeight = 0, children }: SceneObjectToolbarProps) {
  const toolbarRef = useRef<HTMLDivElement>(null);
  const boxRef = useRef(box);
  boxRef.current = box;
  const headerRef = useRef(headerHeight);
  headerRef.current = headerHeight;
  const screenHeaderRef = useRef(headerScreenHeight);
  screenHeaderRef.current = headerScreenHeight;
  const placeRef = useRef<() => void>(() => {});
  useLayoutEffect(() => {
    let frame = 0, until = 0;
    const place = () => {
      const el = toolbarRef.current;
      if (!el) return;
      let { x, y, z } = cameraSource.getSnapshot();
      if (until > performance.now() && canvasRef.current) {
        const values = getComputedStyle(canvasRef.current).transform.match(/^matrix\(([^)]+)\)$/)?.[1].split(",").map(Number);
        if (values?.length === 6 && values.every(Number.isFinite)) [z, , , , x, y] = values;
      }
      const at = boxRef.current;
      const screenHeader = typeof screenHeaderRef.current === "function" ? screenHeaderRef.current(z) : screenHeaderRef.current;
      // 표 위 21px 손잡이도 배율을 따라가므로 막대 바닥과의 화면 간격 6px을 남긴다.
      const gap = target === "table" ? 46 + 21 * z : target === "head" || target === "memo" ? 70 : 46;
      // 제목(head) 막대는 화면 24px 더 띄운다 — 붙어 보였다(Jay 12-01, 힉스필드 간격)
      const transform = `translate(${x + (at.x + at.w / 2) * z}px, ${Math.max(8, y + (at.y - headerRef.current) * z - screenHeader - gap)}px) translateX(-50%)`;
      if (el.style.transform !== transform) el.style.transform = transform;
    };
    const tick = () => {
      frame = 0;
      place();
      if (performance.now() < until) frame = requestAnimationFrame(tick);
    };
    const off = cameraSource.subscribe(ms => {
      cancelAnimationFrame(frame);
      frame = 0;
      until = ms > 0 ? performance.now() + ms : 0;
      place();
      if (ms > 0) frame = requestAnimationFrame(tick);
    });
    const observer = new ResizeObserver(place);
    if (boardRef.current) observer.observe(boardRef.current);
    placeRef.current = place;
    place();
    return () => { off(); observer.disconnect(); cancelAnimationFrame(frame); placeRef.current = () => {}; };
  }, [boardRef, canvasRef, cameraSource, target]);
  useLayoutEffect(() => { placeRef.current(); });
  return <div ref={toolbarRef} className={`scene-object-toolbar scene-${target}-toolbar`} role="toolbar" aria-label={target === "group" ? "그룹 도구" : target === "head" ? "제목 도구" : target === "memo" ? "메모 도구" : target === "table" ? "표 도구" : target === "stroke" ? "선 도구" : "Comfy 도구"}
    onMouseDown={event => {
      event.stopPropagation();
      if (!(event.target as HTMLElement).closest("input, label")) event.preventDefault();
    }} onClick={event => event.stopPropagation()} onDoubleClick={event => event.stopPropagation()}>
    {children}
  </div>;
}
