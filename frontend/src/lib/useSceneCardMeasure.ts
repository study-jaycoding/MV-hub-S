import { useLayoutEffect, useRef } from "react";

// 배율에 흔들리지 않는 실제 크기를 재고 메모와 표의 감시 해제를 맞춘다.
export function useSceneCardMeasure(target: () => HTMLElement | null, signature: string, measure: () => void) {
  const latest = useRef({ target, measure }); latest.current = { target, measure };
  useLayoutEffect(() => {
    const element = latest.current.target();
    if (!element) return;
    const observer = new ResizeObserver(() => latest.current.measure());
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  useLayoutEffect(() => { latest.current.measure(); }, [signature]);
}
