import { outputPickGroup, resolveInputSourceId } from "./sceneEdges";
import type { SceneCard, SceneEdge } from "./scenes";

/** DOM 본문과 GPU 그림이 같은 원래 연결로 채널 이름·색·빈 상태를 고른다. */
export function sceneIoDisplay(card: SceneCard, cards: SceneCard[], cardsById: Map<string, SceneCard>, edges: SceneEdge[]) {
  if (card.kind === "input") {
    const channelOk = !!card.channel && cards.some(c => c.kind === "output" && c.id === card.channel);
    const name = channelOk ? (cardsById.get(card.channel!)?.text || "").trim() : "";
    const tone = channelOk && resolveInputSourceId(card.id, cardsById, edges) ? outputPickGroup(card.channel!, cardsById, edges) : "none";
    return { direction: "in" as const, title: "INPUT", tone, text: name || (card.channel ? "⚠ 미연결" : "출력 선택"), placeholder: !name };
  }
  const edge = edges.find(e => e.to === card.id);
  const source = edge ? cardsById.get(edge.from) : undefined;
  const name = (card.text || "").trim();
  return { direction: "out" as const, title: "OUTPUT", tone: outputPickGroup(card.id, cardsById, edges),
    text: name || (source ? "채널 이름" : "소스 연결"), placeholder: !name };
}
