import { useLayoutEffect, useRef, type RefObject } from "react";
import type { SceneCamera } from "./sceneViewport";
import { groupLabelFactor } from "./useSceneGroupLabelScale";

type CameraSource = { subscribe: (listener: (ms: number) => void) => () => void; getSnapshot: () => SceneCamera };

/** 결과 수 배지(.scene-multi-badge)의 화면 크기를 줌과 함께 0.75~1.5 배로 묶는다(그룹 이름표와 같은 규칙, Jay 12-01).
 *  페이지 카드 이름표(.scene-page-badge)는 같은 줄에 따로 — 축소 때 화면 0.75 배 하한만(확대는 카드 따라, Jay 12-03).
 *  배지는 카드 수만큼이라 하나씩 쓰지 않고, 이 캔버스 층의 배지만 고르는 <style> 한 줄(--scene-badge-scale = f/z)을
 *  줌이 바뀔 때만 다시 쓴다 — 보드 조상에 변수를 두지 않는다(성능 계약). 팬엔 쓰기 없음.
 *  active = DOM 배지가 그려져 있음. GPU 판(덧판 없음)에선 쓰지도 실제 배율을 읽지도 않고, 다시 켜지는 그리기에서 한 번 맞춘다(12-02 실측: 휠 비용).
 *  shortcut: 시트 한 줄 바꾸기가 배지만 다시 계산한다는 것은 브라우저 무효화 동작에 기댄 것 — 카드가 아주 많은 씬에서 줌이 무거우면 실측 후 배지별 쓰기로. */
let nextScope = 0;
export function useSceneBadgeScale(canvasRef: RefObject<HTMLDivElement>, cameraSource: CameraSource, enabled: boolean, active = true) {
  const activeRef = useRef(active);
  const syncRef = useRef<() => void>(() => {});
  // 아래 구독 효과보다 먼저 — 같은 그리기에서 둘 다 바뀌면 구독 효과가 새 값을 본다
  useLayoutEffect(() => { activeRef.current = active; if (active) syncRef.current(); }, [active]);
  useLayoutEffect(() => {
    // 배지가 없는 판에서는 카메라를 듣지 않는다 — 카메라를 들으면 모니터 배율 감시도 같이 켜진다(useSceneViewport.cameraSource)
    if (!enabled) return;
    // 이 캔버스 층만 고른다 — 한 문서에 캔버스가 둘이어도 배율이 섞이지 않고, 다른 창(문서)에 그려도 그 문서 head 에 넣는다(Codex 리뷰)
    const canvas = canvasRef.current;
    if (!canvas) return;
    const scope = `b${++nextScope}`;
    canvas.dataset.badgeScope = scope;
    const style = canvas.ownerDocument.createElement("style");
    style.dataset.sceneBadgeScale = scope;
    canvas.ownerDocument.head.append(style);
    let frame = 0, until = 0, last = "";
    const place = () => {
      let { z } = cameraSource.getSnapshot();
      // 화면 맞춤(250ms) 동안은 목표가 아니라 지금 그려진 배율을 따른다(그룹 이름표 훅과 같다)
      if (until > performance.now()) {
        const values = getComputedStyle(canvas).transform.match(/^matrix\(([^)]+)\)$/)?.[1].split(",").map(Number);
        if (values?.length === 6 && values.every(Number.isFinite)) z = values[0];
      }
      if (!(z > 0)) return;
      // 결과 수 배지 = 화면 0.75~1.5 배 · 페이지 카드 이름표 = 확대는 카드 따라(노드 이름표처럼), 축소만 화면 0.75 배 하한(Jay 12-03 ⑮-3 B)
      const round = (value: number) => Math.round(value * 1000) / 1000, sel = `[data-badge-scope="${scope}"]`;
      const text = `${sel} .scene-multi-badge{--scene-badge-scale:${round(groupLabelFactor(z) / z)}}${sel} .scene-page-badge{--scene-badge-scale:${round(Math.max(z, 0.75) / z)}}`;
      if (text !== last) { last = text; style.textContent = text; }
    };
    // 꺼진 동안엔 전환 끝 시각만 기억한다 — 전환 중에 켜지면 실제 배율로 맞추고 남은 틱을 잇는다
    const sync = () => {
      cancelAnimationFrame(frame); frame = 0;
      if (!activeRef.current) return;
      place();
      if (performance.now() < until) frame = requestAnimationFrame(sync);
    };
    const off = cameraSource.subscribe(ms => {
      until = ms > 0 ? performance.now() + ms : 0;
      sync();
    });
    syncRef.current = sync;
    sync();
    return () => { off(); cancelAnimationFrame(frame); syncRef.current = () => {}; style.remove(); if (canvas.dataset.badgeScope === scope) delete canvas.dataset.badgeScope; };
  }, [canvasRef, cameraSource, enabled]);
}
