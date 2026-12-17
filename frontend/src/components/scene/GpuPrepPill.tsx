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

/** 장면을 연 뒤 첫 GPU 준비 동안 판 위 흐린 막 + 가운데 로고·막대(Jay 12-17 시안 B, 글자 없음). 누름은 받지 않는다(scene.css) —
 *  누르면 그 카드가 반응하고, 그 입력이 준비를 다시 시작해 막이 걷힌다. 막대 = 알약과 같은 진행 수, 수를 모르면 D-1 처럼 미끄러진다. */
export function GpuPrepVeil({ store, token, probing }: { store: GpuPrepStore; token: number; probing: boolean }) {
  const t = useT();
  const progress = useSyncExternalStore(store.subscribe, store.get);
  const ratio = probing ? 1 : progress.token === token && progress.total > 0 ? progress.done / progress.total : null;
  return (
    <div className="scene-gpu-veil" role="status">
      <img className="canvas-loading-logo" src={`${import.meta.env.BASE_URL}icon-192.png`} alt="" />
      <div className="canvas-loading-track">{ratio === null ? <i /> : <b style={{ transform: `scaleX(${ratio})` }} />}</div>
      <span className="canvas-loading-label">{t("GPU 준비 중")}</span>
    </div>
  );
}

/** 막은 장면마다 첫 준비에만 — 입력으로 다시 시작한 준비(토큰이 바뀜)나 검사 중 입력이 온 준비는 알약으로. 안 그러면 일하다 1초 쉴 때마다 막이 덮는다.
 *  memo 는 판이 들고 있는 기억이라 여기서 고친다. */
export function firstPrepVeil(memo: { sceneId: string; token: number }, preparing: boolean, sceneId: string, token: number, idle: boolean): boolean {
  if (!preparing) return false;
  if (memo.sceneId !== sceneId) { memo.sceneId = sceneId; memo.token = token; }
  if (!idle) memo.token = -1;
  return memo.token === token;
}
