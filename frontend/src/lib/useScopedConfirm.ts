import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { subscribeAccountContext } from "./accountScope";
import { askConfirm, askNotice, type ConfirmOptions } from "./askConfirm";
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

export const CONFIRM_STALE = "묻는 동안 내용이 바뀌어 실행하지 않았습니다. 확인한 뒤 다시 눌러 주세요.";

// 기준(targets)에는 폴링·동기화마다 새로 서는 목록을 넣지 않는다 — 번호·이름처럼 대상이 정말 바뀔 때만 달라지는 값만 넣는다.
// 같은 화면의 재진입은 거절한다. 연결이 바뀌었다 돌아오거나 열린 화면이 사라져도 옛 답은 쓰지 않는다.
export function useScopedConfirm(...targets: unknown[]) {
  const pending = useRef(false);
  const mounted = useRef(false);
  useLayoutEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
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
      if (!await askConfirm(message, options) || changed || !mounted.current) return false;
      // '확인'을 눌렀는데 말없이 끝나지 않게 한다 — 화면은 그대로인데 물어본 대상만 바뀐 때다.
      if (!scope.live) void askNotice(CONFIRM_STALE);
      return scope.live;
    } finally {
      unsubscribe();
      pending.current = false;
    }
  }, [scope]);
}
