import type { Generation } from "../../types";
import { assetIdentity } from "../../shared/contracts/assets";
import { ownEntry } from "../../lib/ownEntry";
import { generationForCard } from "../../lib/sceneMedia";
import { reconcileRefs } from "../../lib/sceneDerive";
import { collectListInputs, collectRenderGenCardIds, listGenItems, resolvePortEdges } from "../../lib/sceneEdges";
import { variantIds, type SceneCard, type SceneEdge, type SceneRef } from "../../lib/scenes";

export function gatherCanvasReferences(
  cardId: string,
  cards: readonly SceneCard[],
  edges: SceneEdge[],
  generations: Readonly<Record<string, Generation>>,
  listed?: Set<SceneRef>, // 받으면 List 로 온 참조를 담는다(reconcileRefs 가 List 차례 자리에 끼움)
): SceneRef[] {
  const byId = new Map(cards.map(card => [card.id, card] as const));
  const resolved = resolvePortEdges(byId, edges);
  return gatherResolvedReferences(byId, resolved, generations, resolved.filter(edge => edge.to === cardId), listed);
}

function gatherResolvedReferences(
  byId: Map<string, SceneCard>, resolved: SceneEdge[], generations: Readonly<Record<string, Generation>>,
  incoming: readonly SceneEdge[], listed?: Set<SceneRef>,
): SceneRef[] {
  const sources = incoming.map(edge => byId.get(edge.from))
    .filter((card): card is SceneCard => !!card &&
      (card.kind === "reference" || card.kind === "generation" || card.kind === "list" || card.kind === "render"))
    .sort((a, b) => a.y !== b.y ? a.y - b.y : a.x - b.x);
  const refs: SceneRef[] = [];
  const seen = new Set<string>();
  const tagged = (items: SceneRef[]) => items.map(ref => ({ ...ref, from_card: true as const }));
  const addGeneration = (card?: SceneCard) => {
    const id = card?.genId || (card ? variantIds(card)[0] : undefined);
    const generation = generationForCard(card, id ? ownEntry(generations, id) : undefined);
    const asset = generation?.assets?.[0];
    const key = `${id}\n${asset?.file_path}`;
    if (!id || !asset || seen.has(key)) return;
    seen.add(key);
    refs.push(...tagged([{
      ...assetIdentity(asset),
      file_path: asset.asset_content_id ? asset.file_path : asset.source_url || asset.file_path,
      type: asset.type,
      name: generation?.source_name || `${asset.type === "video" ? "vid" : "img"}-${id.slice(0, 8)}`,
      thumb: asset.thumbnail_path || asset.file_path,
      source_gen_id: id,
    }]));
  };
  for (const source of sources) {
    if (source.kind === "reference" && source.refs) refs.push(...tagged(source.refs));
    else if (source.kind === "generation") addGeneration(source);
    else if (source.kind === "list") {
      const start = refs.length;
      const inputs = collectListInputs(source.id, byId, resolved);
      if (inputs.kind === "reference") {
        for (const id of inputs.referenceCardIds) {
          const card = byId.get(id);
          // 섞인 리스트의 생성물 항목은 그 결과물 — 그 카드의 refs 는 그 카드가 받은 입력이다(2026-10-22)
          if (card?.kind === "reference") { if (card.refs) refs.push(...tagged(card.refs)); }
          else addGeneration(card);
        }
      } else if (inputs.kind === "generation") {
        for (const card of listGenItems(inputs, byId, generations)) addGeneration(card);
      }
      for (const ref of refs.slice(start)) listed?.add(ref);
    } else if (source.kind === "render") {
      for (const id of collectRenderGenCardIds(source.id, byId, resolved)) addGeneration(byId.get(id));
    }
  }
  return refs;
}

// 카드의 참조를 연결 상태로 맞춘다 — List 로 새로 온 참조는 List 차례 자리에(reconcileRefs 의 listed)
export function reconcileCanvasReferences(
  existing: SceneRef[], cardId: string, cards: readonly SceneCard[], edges: SceneEdge[], generations: Readonly<Record<string, Generation>>,
): SceneRef[] {
  const listed = new Set<SceneRef>();
  return reconcileRefs(existing, gatherCanvasReferences(cardId, cards, edges, generations, listed), listed);
}

export function withCanvasReferences(
  cards: SceneCard[], edges: SceneEdge[], generations: Readonly<Record<string, Generation>>,
): SceneCard[] {
  if (!cards.some(card => card.kind === "generation")) return cards.slice();
  // 한 확정의 같은 그래프를 생성 카드마다 다시 해석하지 않는다. 호출 사이에는 좌표/무선 입력/메타를 재사용하지 않는다.
  const byId = new Map(cards.map(card => [card.id, card] as const));
  const resolved = resolvePortEdges(byId, edges);
  const incoming = new Map<string, SceneEdge[]>();
  for (const edge of resolved) {
    const group = incoming.get(edge.to);
    if (group) group.push(edge);
    else incoming.set(edge.to, [edge]);
  }
  return cards.map(card => {
    if (card.kind !== "generation") return card;
    const listed = new Set<SceneRef>();
    const refs = reconcileRefs(card.refs || [], gatherResolvedReferences(byId, resolved, generations, incoming.get(card.id) ?? [], listed), listed);
    // 값이 같은 참조 정리로 마지막 이동 미리보기를 무효화하지 않는다.
    if (card.refs?.length === refs.length && refs.every((ref, i) => {
      const before = card.refs![i];
      return (Object.keys({ ...before, ...ref }) as (keyof SceneRef)[]).every(key => Object.is(before[key], ref[key]));
    })) return card;
    return { ...card, refs };
  });
}
