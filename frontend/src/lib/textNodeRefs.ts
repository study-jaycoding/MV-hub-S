// 텍스트 노드에 이어진 레퍼런스의 번호(@image1·@video1) — 알약(TextCard)과 KT 노드(sceneKt)가 같은 번호를 쓴다.
import type { Generation } from "../types";
import { ownEntry } from "./ownEntry";
import { collectListInputs, comfyResultCards, listGenItems } from "./sceneEdges";
import { generationForCard } from "./sceneMedia";
import { variantIds, type SceneCard, type SceneEdge, type SceneRef } from "./scenes";

export interface TextNodeRef {
  label: string; // @image1 — textTokenInfo 의 key 와 같은 꼴
  kind: "image" | "video" | "audio";
  card: SceneCard;
  slot: number; // 레퍼런스 카드 안의 자리
  ref?: SceneRef; // 레퍼런스 카드의 것
  gen?: Generation; // 생성물의 것(자료를 아직 못 받았으면 없음)
  genId?: string;
}

/** 위에서 아래, 같은 높이면 왼쪽부터 종류별로 번호를 매긴다. 리스트는 순서대로 펼친다. edges = 무선 Input 을 실제 소스로 푼 연결. */
export function textNodeRefs(
  textId: string, cardsById: Map<string, SceneCard>, edges: SceneEdge[], genData: Record<string, Generation>, missingIds?: ReadonlySet<string>,
): TextNodeRef[] {
  const counters = { image: 0, video: 0, audio: 0 };
  const found: TextNodeRef[] = [];
  const seen = new Map<string, boolean>(); // 이미 번호를 준 생성물 → Comfy 가 준 것인가
  const add = (type: string | undefined, item: Omit<TextNodeRef, "label" | "kind">) => {
    const kind = type === "video" || type === "audio" ? type : "image";
    found.push({ ...item, kind, label: `@${kind}${++counters[kind]}` });
  };
  const addCard = (card: SceneCard) => {
    if (card.kind === "reference") return (card.refs || []).forEach((ref, slot) => add(ref.type, { card, slot, ref }));
    const genId = card.genId || variantIds(card)[0];
    const gen = generationForCard(card, genId ? ownEntry(genData, genId) : undefined);
    if (!genId || missingIds?.has(genId) || gen?.deleted) return;
    // Comfy 가 끼면 New 로 보내는 참조(features/canvas/references)와 같은 번호 — 같은 생성물은 한 번, 파일 없는 결과는 뺀다.
    //  생성물 카드끼리 겹친 것은 전처럼 각각 번호를 준다(KT 가 그 번호로 원본을 찾는다).
    const key = `${genId}\n${gen?.assets?.[0]?.file_path}`, comfy = card.kind === "comfy";
    if ((seen.has(key) && (comfy || seen.get(key))) || (comfy && gen && !gen.assets?.length)) return;
    seen.set(key, comfy);
    add(gen?.assets?.[0]?.type, { card, slot: 0, gen, genId });
  };
  const sources = edges.filter(edge => edge.to === textId).map(edge => cardsById.get(edge.from)).filter((card): card is SceneCard => !!card)
    .sort((a, b) => a.y - b.y || a.x - b.x);
  for (const source of sources) {
    if (source.kind === "reference" || source.kind === "generation" || source.kind === "kt") addCard(source);
    else if (source.kind === "comfy") comfyResultCards(source).forEach(addCard);
    else if (source.kind === "list")
      listGenItems(collectListInputs(source.id, cardsById, edges), cardsById, genData, missingIds && (id => missingIds.has(id))).forEach(addCard);
  }
  return found;
}
