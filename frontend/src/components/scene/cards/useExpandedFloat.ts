// 노드를 그 자리에서 키운 떠 있는 칸(List·Render 의 두 번 누름 펼침) — 여닫기 규칙 한 곳.
//  펼친 동안: 카드를 다른 카드 위로(data-pop-open — 텍스트 노드·입력 고르기와 같은 표식) + 노드 테두리를 숨겨 커진 것처럼(data-list-expanded).
//  바깥을 누르거나 Esc 면 접는다(텍스트 노드의 편집 끝과 같다). 위에 창(칸에서 연 크게 보기·결과 창)이 떠 있으면 그 누름·키는 그 창의 것이다.
import { useEffect, useRef } from "react";
import { backgroundKeysBlocked } from "../../../lib/keyGate";
import { isKeyHandled, markKeyHandled } from "../../../lib/keyHandled";

export function useExpandedFloat(expanded: boolean, onCollapse?: () => void) {
  const floatRef = useRef<HTMLDivElement>(null);
  const collapseRef = useRef(onCollapse);
  collapseRef.current = onCollapse;
  useEffect(() => {
    const float = floatRef.current;
    const cardEl = float?.closest(".scene-card");
    if (!expanded || !float || !cardEl) return;
    cardEl.setAttribute("data-pop-open", "");
    cardEl.setAttribute("data-list-expanded", "");
    const onDown = (e: MouseEvent) => {
      const t = e.target as Element;
      // 칸의 ▤ 로 연 '생성 결과' 창은 keyGate 겹이 아니라(격자를 품은 창) 따로 본다 — 그 창을 만지는 동안 펼친 채로 둔다
      if (backgroundKeysBlocked() || float.contains(t) || t.closest?.(".scene-varpop-backdrop")) return;
      collapseRef.current?.();
    };
    const onKey = (e: KeyboardEvent) => {
      // 결과 창이 떠 있으면 Esc 도 그 창의 것(고른 것 풀기 → 닫기) — 마우스 쪽과 같은 예외
      if (e.key !== "Escape" || backgroundKeysBlocked() || isKeyHandled(e) || document.querySelector(".scene-varpop-backdrop")) return;
      markKeyHandled(e); // 같은 Esc 가 보드의 선택 풀기까지 하지 않게(텍스트 노드의 Esc 와 같다)
      collapseRef.current?.();
    };
    document.addEventListener("mousedown", onDown, true);
    window.addEventListener("keydown", onKey, true); // 보드의 window 키 처리보다 먼저
    return () => {
      document.removeEventListener("mousedown", onDown, true);
      window.removeEventListener("keydown", onKey, true);
      cardEl.removeAttribute("data-pop-open");
      cardEl.removeAttribute("data-list-expanded");
    };
  }, [expanded]);
  return floatRef;
}
