import type { Generation } from "../../types";
import { assetIdentity } from "../../shared/contracts/assets";
import { ownEntry } from "../../lib/ownEntry";
import { generationForCard } from "../../lib/sceneMedia";
import { referenceThumb } from "../../lib/media";
import { reconcileRefs } from "../../lib/sceneDerive";
import { collectListInputs, collectRenderGenCardIds, comfyResultCards, listGenItems, resolvePortEdges } from "../../lib/sceneEdges";
import { variantIds, type SceneCard, type SceneEdge, type SceneRef } from "../../lib/scenes";

type OnReference = (ref: SceneRef, card: SceneCard, slot: number) => void;

export function gatherCanvasReferences(
  cardId: string,
  cards: readonly SceneCard[],
  edges: SceneEdge[],
  generations: Readonly<Record<string, Generation>>,
  listed?: Set<SceneRef>, // 받으면 List·Comfy 로 온 참조를 담는다(reconcileRefs 가 그 차례 자리에 끼움)
  onReference?: OnReference,
): SceneRef[] {
  const byId = new Map(cards.map(card => [card.id, card] as const));
  const resolved = resolvePortEdges(byId, edges);
  return gatherResolvedReferences(byId, resolved, generations, resolved.filter(edge => edge.to === cardId), listed, undefined, onReference);
}

type ListReorder = { lists: Set<string>; items: Set<string>; refs: Set<SceneRef> };

function gatherResolvedReferences(
  byId: Map<string, SceneCard>, resolved: SceneEdge[], generations: Readonly<Record<string, Generation>>,
  incoming: readonly SceneEdge[], listed?: Set<SceneRef>, reorder?: ListReorder, onReference?: OnReference,
): SceneRef[] {
  const sources = incoming.map(edge => byId.get(edge.from))
    .filter((card): card is SceneCard => !!card &&
      (card.kind === "reference" || card.kind === "generation" || card.kind === "kt" || card.kind === "comfy" || card.kind === "list" || card.kind === "render"))
    .sort((a, b) => a.y !== b.y ? a.y - b.y : a.x - b.x);
  const refs: SceneRef[] = [];
  const seen = new Set<string>();
  const tagged = (card: SceneCard, items: SceneRef[]) => items.map((ref, slot) => {
    const copy = { ...ref, from_card: true as const };
    onReference?.(copy, card, slot);
    return copy;
  });
  const addGeneration = (card?: SceneCard) => {
    const id = card?.genId || (card ? variantIds(card)[0] : undefined);
    const generation = generationForCard(card, id ? ownEntry(generations, id) : undefined);
    const asset = generation?.assets?.[0];
    const key = `${id}\n${asset?.file_path}`;
    if (!card || !id || generation?.deleted || !asset || seen.has(key)) return;
    seen.add(key);
    refs.push(...tagged(card, [{
      ...assetIdentity(asset),
      file_path: asset.asset_content_id ? asset.file_path : asset.source_url || asset.file_path,
      type: asset.type,
      name: generation?.source_name || `${asset.type === "video" ? "vid" : "img"}-${id.slice(0, 8)}`,
      thumb: referenceThumb(asset),
      source_gen_id: id,
    }]));
  };
  for (const source of sources) {
    if (source.kind === "reference" && source.refs) refs.push(...tagged(source, source.refs));
    else if (source.kind === "generation" || source.kind === "kt") addGeneration(source);
    else if (source.kind === "comfy") {
      const start = refs.length;
      comfyResultCards(source).forEach(addGeneration);
      refs.slice(start).forEach(ref => listed?.add(ref)); // 자료가 늦게 와도 제자리에 끼운다
    } else if (source.kind === "list") {
      const inputs = collectListInputs(source.id, byId, resolved);
      for (const item of listGenItems(inputs, byId, generations)) {
        const start = refs.length;
        if (item.kind === "reference") refs.push(...tagged(item, item.refs || []));
        else addGeneration(item);
        for (let i = start; i < refs.length; i++) {
          listed?.add(refs[i]);
          if (reorder?.lists.has(source.id) && reorder.items.has(item.id)) reorder.refs.add(refs[i]);
        }
      }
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
  cards: SceneCard[], edges: SceneEdge[], generations: Readonly<Record<string, Generation>>, orderedListId?: string,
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
  // 명시적인 재정렬에만 적용. 중첩 경로의 바깥 리스트에서 들어온 다른 항목은 제외한다.
  let reorder: ListReorder | undefined;
  if (orderedListId) {
    const inputs = collectListInputs(orderedListId, byId, resolved);
    const lists = new Set([orderedListId]);
    const parents = new Map<string, string[]>();
    for (const edge of resolved) {
      if (byId.get(edge.to)?.kind !== "list" || byId.get(edge.from)?.kind !== "list") continue;
      const siblings = parents.get(edge.from);
      if (siblings) siblings.push(edge.to);
      else parents.set(edge.from, [edge.to]);
    }
    for (const id of lists) for (const parent of parents.get(id) ?? []) lists.add(parent);
    reorder = { lists, items: new Set([...inputs.generationCardIds, ...inputs.referenceCardIds]), refs: new Set() };
  }
  return cards.map(card => {
    if (card.kind !== "generation") return card;
    const listed = new Set<SceneRef>();
    reorder?.refs.clear();
    const target = gatherResolvedReferences(byId, resolved, generations, incoming.get(card.id) ?? [], listed, reorder);
    const refs = reconcileRefs(card.refs || [], target, listed);
    // reconcileRefs는 연결 참조만 target 객체로 돌려준다. 같은 파일의 수동 참조도 제자리를 지킨다.
    if (reorder?.refs.size) {
      const placed = new Set(refs);
      const sorted = [...reorder.refs].filter(ref => placed.has(ref));
      let index = 0;
      for (let i = 0; i < refs.length; i++) if (reorder.refs.has(refs[i])) refs[i] = sorted[index++];
    }
    // 값이 같은 참조 정리로 마지막 이동 미리보기를 무효화하지 않는다.
    if (card.refs?.length === refs.length && refs.every((ref, i) => {
      const before = card.refs![i];
      return (Object.keys({ ...before, ...ref }) as (keyof SceneRef)[]).every(key => Object.is(before[key], ref[key]));
    })) return card;
    return { ...card, refs };
  });
}
