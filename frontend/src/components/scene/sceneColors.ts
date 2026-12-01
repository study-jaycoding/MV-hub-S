// 씬 공용 상수 — SceneBoard 와 카드 컴포넌트들이 함께 쓴다(순환 import 방지용 분리, R2).

// 카드 기본 크기(px) — 리스트 썸네일 비례 계산(ListCard)·기본 배치 등 공용.
export { CARD_W, CARD_H } from "../../lib/sceneDerive";

// 씬 공용 색 상수 — SceneBoard(그룹 팔레트)와 카드 컴포넌트(HeadCard 글씨색)가 함께 쓴다.
//  (R2 분할로 HeadCard 가 별도 파일이 되면서, SceneBoard 역참조(순환 import)를 피해 여기로 분리.)
// 그룹 고정 색 팔레트(팝오버 프리셋). 이 외의 색은 '커스텀'(네이티브 컬러픽커)으로 지정.
export const GROUP_COLORS = ["#e5484d", "#f5a524", "#e8c341", "#46a758", "#3b9eff", "#8b7bff", "#e93d82", "#8b98a5"];
// Head 글씨 색 — 힉스필드 막대처럼 진한 줄 11 + 옅은 줄 10(+ 끝 칸 = 직접 고르기)(Jay 12-01)
export const HEAD_TEXT_COLORS = [
  ["#ffffff", "#8e8e93", "#ef4444", "#f97316", "#facc15", "#22c55e", "#5ac8fa", "#0a84ff", "#bf5af2", "#ff375f", "#000000"],
  ["#e5e7eb", "#fecaca", "#fed7aa", "#fef08a", "#bbf7d0", "#bae6fd", "#bfdbfe", "#ddd6fe", "#fbcfe8", "#fdf4e3"],
];
// Head 배경 색 — 힉스필드 'Background color' 8색. 판에는 24% 로 깔린다(sceneHead.headBackground)
export const HEAD_BG_COLORS = ["#e2e8f0", "#86efac", "#fde68a", "#fca5a5", "#99f6e4", "#93c5fd", "#f9a8d4", "#9ca3af"];
