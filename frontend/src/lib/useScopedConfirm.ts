import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { subscribeAccountContext } from "./accountScope";
import { askConfirm, type ConfirmOptions } from "./askConfirm";
import { subscribeApiPause, subscribeAuthToken } from "./http";

function onAccountChange(invalidate: () => void) {
  const stops = [subscribeAccountContext(invalidate), subscribeAuthToken(invalidate), subscribeApiPause(invalidate)];
  return () => stops.forEach(stop => stop());
}

// 안내·진행 상태를 직접 그리는 HostConfirm도 계정이나 원래 화면이 바뀌면 닫는다.
export function useConfirmTarget<T>(...scope: unknown[]) {
  const [target, setTarget] = useState<T | null>(null);
  useLayoutEffect(() => { setTarget(null); }, scope);
  useLayoutEffect(() => {
    if (target !== null) return onAccountChange(() => setTarget(null));
  }, [target]);
  return [target, setTarget] as const;
}

// 같은 화면의 재진입은 거절한다. 연결이 바뀌었다 돌아오거나 열린 화면이 사라져도 옛 답은 쓰지 않는다.
export function useScopedConfirm(...targets: unknown[]) {
  const pending = useRef(false);
  const scope = useMemo(() => ({ live: false }), targets);
  useLayoutEffect(() => {
    scope.live = true;
    return () => { scope.live = false; };
  }, [scope]);

  return useMemo(() => async (message: string, options: ConfirmOptions) => {
    if (pending.current || !scope.live) return false;
    pending.current = true;
    let changed = false;
    const invalidate = () => { changed = true; };
    const unsubscribe = onAccountChange(invalidate);
    try {
      return await askConfirm(message, options) && scope.live && !changed;
    } finally {
      unsubscribe();
      pending.current = false;
    }
  }, [scope]);
}
