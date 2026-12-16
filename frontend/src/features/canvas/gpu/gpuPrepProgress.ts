// GPU 판 준비 진행 — 화면에 보이는 카드 중 GPU 에 구워진 수(Jay 12-16 시안 D 'GPU 준비 중 n/m' 알약).
//  GPU 판은 매 프레임 굽기를 하므로, 숫자는 작은 저장소로 알약에만 넘긴다(SceneBoard 를 다시 그리지 않음).

export interface GpuPrepProgress { token: number; done: number; total: number }

export function createGpuPrepStore() {
  let value: GpuPrepProgress = { token: -1, done: 0, total: 0 };
  const listeners = new Set<() => void>();
  return {
    get: (): GpuPrepProgress => value,
    set: (token: number, done: number, total: number): void => {
      if (value.token === token && value.done === done && value.total === total) return;
      value = { token, done, total };
      for (const listener of listeners) listener();
    },
    subscribe: (listener: () => void): (() => void) => {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  };
}

export type GpuPrepStore = ReturnType<typeof createGpuPrepStore>;

/** 보이는 카드의 그림 요청 중 구워진 수 — GPU 판의 '준비 끝' 판정(allVisibleBaked)과 같은 대상을 센다. */
export function countPrepared(requests: readonly { id: string }[], visible: ReadonlySet<string>, baked: (id: string) => unknown): [done: number, total: number] {
  let done = 0, total = 0;
  for (const request of requests) {
    if (!visible.has(request.id)) continue;
    total++;
    if (baked(request.id)) done++;
  }
  return [done, total];
}
