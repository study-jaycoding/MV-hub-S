import { flashMsg } from "./flash";
import { t } from "./i18n";
import { useScopedConfirm } from "./useScopedConfirm";

// 재생성(↻)은 묻고 나서 보낸다. 문구의 띄어쓰기도 Jay 결정(2026-12-25). 카드가 아니라 화면(App·SceneBoard)에서 부른다 —
//  캔버스 카드의 단추는 마우스가 확인 창으로 옮겨 가면 사라져, 카드에서 물으면 답이 버려진다.
export function useConfirmRegenerate(...targets: unknown[]) {
  const ask = useScopedConfirm(...targets);
  // blocked = 묻지 않고 알릴 까닭. 앞 요청이 나가 있을 때 물으면 그사이 끝나 '처리 중' 막기를 지나 한 장이 더 결제된다.
  return <A extends unknown[]>(run: (...args: A) => unknown, blocked?: (...args: A) => string | null) => async (...args: A): Promise<void> => {
    const reason = blocked?.(...args);
    if (reason) { flashMsg(reason); return; }
    if (await ask(t("재생성 하시겠습니까?"), { title: t("재생성"), confirmLabel: "재생성", accent: true })) await run(...args);
  };
}
