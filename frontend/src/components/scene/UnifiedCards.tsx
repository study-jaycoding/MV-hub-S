import { useLayoutEffect, useSyncExternalStore, type ReactNode } from "react";
import type { UnifiedBoardStore } from "../../lib/unifiedBoardStore";

/** 부모 판은 구독하지 않는다. 같은 부모·키로 DOM 판과 산 카드 층을 이어 쓴다. */
export function UnifiedCards({ store, enabled, order, renderCard, fallback, committed, pinned }: {
  pinned: ReadonlySet<string>; store: UnifiedBoardStore; enabled: boolean; order: ReadonlyMap<string, number>;
  renderCard: (id: string) => ReactNode; fallback: () => ReactNode; committed: () => void;
}) {
  const ids = useSyncExternalStore(store.subscribe, store.getSnapshot);
  useLayoutEffect(() => { if (enabled) committed(); }, [ids, enabled, committed]);
  return enabled ? [...new Set([...ids, ...pinned])].sort((a, b) => order.get(a)! - order.get(b)!).map(renderCard) : fallback();
}
