// 레퍼런스 개수 넘침 줄 — 평소엔 그리지 않고 한도를 넘었을 때만 쓴다(Jay 11-27). "이미지 11/10 · 영상 0/5 · 오디오 0/5", 넘친 종류만 굵게.
//  하단 바 레퍼런스 칸 · 캔버스 생성 카드 · Comfy 카드의 Generate 막대 밑이 같이 쓴다. 계산은 spotlightPromptConfig.overLimitItems.
import type { RefCountItem } from "../../lib/spotlightPromptConfig";

export function RefOverLine({ items }: { items: readonly RefCountItem[] }) {
  return (
    <span className="ref-over-line" role="status">
      {items.map((item, index) => (
        <span key={item.kind}>
          {index > 0 ? " · " : ""}
          {item.over ? <b>{`${item.label} ${item.count}/${item.max}`}</b> : `${item.label} ${item.count}/${item.max}`}
        </span>
      ))}
    </span>
  );
}
