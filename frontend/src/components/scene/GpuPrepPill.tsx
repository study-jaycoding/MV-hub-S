import { useEffect, useState, useSyncExternalStore } from "react";
import type { GpuPrepStore } from "../../features/canvas/api";
import { useT } from "../../lib/i18n";

export const GPU_PREP_SHOW_DELAY_MS = 300; // 이보다 빨리 끝나면 안 띄운다(깜빡임 방지)

/** GPU 판 준비 알약 — 줌 막대 왼쪽 바깥(Jay 12-16 시안 D). 막대 안 자식이라 막대 배율(0.75·0.9)을 같이 따른다.
 *  숫자 = 화면에 보이는 카드 중 GPU 에 구워진 수. probing(마지막 확인) 동안은 막대를 가득 채우고 숫자는 뺀다. */
export function GpuPrepPill({ store, token, probing }: { store: GpuPrepStore; token: number; probing: boolean }) {
  const t = useT();
  const [shown, setShown] = useState(false);
  useEffect(() => {
    const timer = window.setTimeout(() => setShown(true), GPU_PREP_SHOW_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, []);
  const progress = useSyncExternalStore(store.subscribe, store.get);
  if (!shown) return null;
  const counted = !probing && progress.token === token && progress.total > 0;
  const ratio = probing ? 1 : counted ? progress.done / progress.total : 0;
  return (
    <div className="scene-gpu-prep" role="status">
      <span className="scene-gpu-prep-spin" aria-hidden />
      {t("GPU 준비 중")}
      {counted && <span className="scene-gpu-prep-num">{progress.done}/{progress.total}</span>}
      <i className="scene-gpu-prep-bar" style={{ transform: `scaleX(${ratio})` }} />
    </div>
  );
}
