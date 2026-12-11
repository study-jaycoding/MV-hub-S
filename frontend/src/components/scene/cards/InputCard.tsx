// Input(무선 수신) 카드 본문 — SceneBoard 렌더 분할(R2). 셸은 부모 소유, Fragment 만 반환(규칙은 OutputCard 참고).
import type React from "react";
import type { SceneCard, SceneEdge } from "../../../lib/scenes";
import { inputPickLanes, outputPickGroup } from "../../../lib/sceneEdges";
import { sceneIoDisplay } from "../../../lib/sceneIoDisplay";
import { IoCardBody } from "../../../shared/ui/IoCardBody";
import { InputChannelPicker } from "./InputChannelPicker";

export function InputCard({
  card,
  sel,
  cards,
  cardsById,
  edges,
  setNodeChannel,
  onOutPortDown,
}: {
  card: SceneCard;
  sel: boolean;
  cards: SceneCard[];
  cardsById: Map<string, SceneCard>;
  edges: SceneEdge[];
  setNodeChannel: (cardId: string, channel: string) => void;
  onOutPortDown: (e: React.MouseEvent, cardId: string) => void;
}) {
  // Input(무선 수신) — output 채널 하나를 골라 그 소스에 직접 연결한 것처럼 사용.
  const outputs = cards.filter((c) => c.kind === "output");
  const chOk = !!card.channel && outputs.some((o) => o.id === card.channel);
  return (
    <>
      <IoCardBody display={sceneIoDisplay(card, cards, cardsById, edges)} />
      {sel && (
        <div className="scene-portedit" onMouseDown={(e) => e.stopPropagation()}>
          {/* 출력 고르기 — 종류별 무리·검색·이어진 칸에 맞는 것만(Jay 2026-10-29) */}
          <InputChannelPicker
            items={outputs.map((o) => ({
              id: o.id,
              name: (o.text || "").trim() || "(이름 없음)",
              group: outputPickGroup(o.id, cardsById, edges),
            }))}
            value={chOk ? card.channel! : ""}
            lanes={inputPickLanes(card.id, cardsById, edges)}
            onPick={(id) => setNodeChannel(card.id, id)}
          />
        </div>
      )}
      <span
        className="scene-port out"
        onMouseDown={(e) => onOutPortDown(e, card.id)}
        title={"입력 노드 출력\n드래그 = 원하는 곳에 연결\n고른 출력의 소스처럼 동작한다"}
      />
    </>
  );
}
