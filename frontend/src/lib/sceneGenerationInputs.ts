// 캔버스 생성카드의 실제 Higgsfield 요청 재료와 실행 중 변경 감지용 지문.
// Comfy 런타임 출력은 실행마다 달라지는 정상 값이므로 고정 오버레이로 치환하고,
// 모델·파라미터·정적 텍스트·레퍼런스 및 동적 출력의 연결 순서만 비교한다.
// 모델은 연결 모델 노드가 우선이고, 노드가 하나도 없으면 호출부가 넘긴 하단 프롬프트 모델(fallbackModel)을 쓴다.
import type { ChipRef } from "./promptEditor";
import { assetIdentity, isLiveProjectRef } from "../shared/contracts/assets";
import {
  collectGenModel,
  collectListInputs,
  collectGenRefs,
  collectGenText,
  collectRenderGenCardIds,
  comfyDeclaredKinds,
  comfyResultCards,
  listGenItems,
  resolvePortEdges,
  type ComfyOutputsById,
  type GenerationRefSlot,
} from "./sceneEdges";
import { ownEntry } from "./ownEntry";
import type { Generation } from "../types";
import { shownVariantIds, variantIds, type SceneCard, type SceneEdge, type SceneModelCfg, type SceneRef } from "./scenes";
import { normalizeFolder, parseSceneSetTags } from "./sceneSet";
import { isSvgWithReferences } from "./svgReference";
import { durationForReferences, NO_REFS, type RefSummary } from "./spotlightPromptConfig";
import { seedanceTokenRoles } from "./seedancePrompt";

export interface SceneGenerationAssignment {
  projectId?: string;
  folderPath?: string;
  tags: string[];
  assetDestinations?: import("../shared/contracts/generation").GenerationAssetDestination[];
  error?: string;
}

export function sceneAssignmentParams(assignment: SceneGenerationAssignment | undefined,
  projectId: string | undefined, folderPath: string | undefined, armedAutoTags: Set<string>) {
  return {
    activeProjectId: assignment?.projectId ?? projectId,
    folderPath: assignment?.folderPath ?? folderPath,
    tags: assignment?.tags ?? [],
    assetDestinations: assignment?.assetDestinations,
    assignmentError: assignment?.error,
    armedAutoTags: [...armedAutoTags],
  };
}

// 모델 출처 — node: 연결 모델 노드(정확히 1개) / fallback: 하단 프롬프트에 보이던 모델(모델 노드 없는 카드).
export type SceneGenerationModelSource = "node" | "fallback";

export interface SceneGenerationJobInput {
  cardId: string;
  model: string;
  modelSource: SceneGenerationModelSource;
  modelName?: string; // 표시용(알림). 없으면 model id 를 쓴다.
  params: Record<string, unknown>;
  refs: ChipRef[];
  text: string;
  assignment?: SceneGenerationAssignment;
  refError?: string;
}

// 생성카드 1개의 모델과 무관한 요청 재료(연결 텍스트·refs·Set 배정).
export interface SceneGenerationCardInput {
  refs: ChipRef[];
  text: string;
  assignment?: SceneGenerationAssignment;
  refError?: string; // Comfy 결과가 줄어 글의 번호가 다른 파일을 가리키게 됨 — 보내지 않는다
}

export interface SceneGenerationModelChoice {
  model: string;
  modelName?: string;
  params: Record<string, string | number | boolean>;
  source: SceneGenerationModelSource;
}

export interface SceneGenerationInputSnapshot {
  generationIds: string[];
  comfyIds: string[];
  fingerprints: Record<string, string | null>;
}

function connectedOverlayComfyIds(
  cardId: string,
  cardsById: Map<string, SceneCard>,
  resolvedEdges: SceneEdge[],
  comfyIds: readonly string[],
): string[] {
  const candidates = new Set(comfyIds);
  const found = new Set<string>();
  const visited = new Set<string>();
  const stack = resolvedEdges.filter((edge) => edge.to === cardId).map((edge) => edge.from);
  while (stack.length) {
    const id = stack.pop() as string;
    if (visited.has(id)) continue;
    visited.add(id);
    const source = cardsById.get(id);
    if (!source) continue;
    if (source.kind === "comfy") {
      if (candidates.has(id)) found.add(id);
      continue;
    }
    // 동적 미디어 ref를 전달할 수 있는 컨테이너만 거슬러 간다. text는 프롬프트 경로라 제외한다.
    //  렌더도 Comfy 를 모아 리스트로 넘긴다(Comfy → 렌더 → 리스트 — 옛 저장 결과를 이번 결과로 바꿔야 한다, 2026-10-22).
    if (source.kind === "list" || source.kind === "render") {
      for (const edge of resolvedEdges) if (edge.to === id) stack.push(edge.from);
    }
  }
  return [...found];
}

export function collectSceneGenerationAssignment(
  cardId: string,
  cardsById: Map<string, SceneCard>,
  resolvedEdges: SceneEdge[],
): SceneGenerationAssignment | undefined {
  const inputs = resolvedEdges.filter((edge) => edge.to === cardId)
    .map((edge) => ({ edge, card: cardsById.get(edge.from) }))
    .filter((item): item is { edge: SceneEdge; card: SceneCard } => !!item.card)
    .sort((a, b) => (a.edge.order ?? Infinity) - (b.edge.order ?? Infinity) || a.card.y - b.card.y || a.card.x - b.card.x);
  const ids = new Set<string>();
  const containsSet = (id: string, visited = new Set<string>()): boolean => {
    if (visited.has(id)) return false;
    visited.add(id);
    const card = cardsById.get(id);
    return card?.kind === "set" || (card?.kind === "list" && resolvedEdges.some(
      (edge) => edge.to === id && containsSet(edge.from, visited)));
  };
  let error: string | undefined;
  for (const { card } of inputs) {
    if (card.kind === "set") ids.add(card.id);
    if (card.kind === "list") {
      const list = collectListInputs(card.id, cardsById, resolvedEdges);
      if (list.kind === "set") list.setCardIds.forEach((id) => ids.add(id));
      else if ((list.kind === "mixed" || list.kind === "invalid") && containsSet(card.id)) error = "List의 입력 종류가 섞였거나 순환합니다. SET만 연결하세요.";
    }
  }
  const tags: string[] = [], seenTags = new Set<string>();
  const libraries = new Map<string, { projectId: string; folderPath: string }>();
  const assets = new Map<string, import("../shared/contracts/generation").GenerationAssetDestination>();
  for (const id of ids) {
    const source = cardsById.get(id)!;
    const folder = normalizeFolder(source.setCfg?.folder);
    if (folder?.kind === "asset") {
      const destination = { project: folder.project, dir: folder.path, ...(folder.projectId ? { project_id: folder.projectId } : {}) };
      assets.set(JSON.stringify([folder.projectId || folder.project, folder.path]), destination);
    } else if (folder?.projectId && folder.path) {
      libraries.set(JSON.stringify([folder.projectId, folder.path]), { projectId: folder.projectId, folderPath: folder.path });
    }
    for (const tag of parseSceneSetTags(source.setCfg?.tagsText)) {
      const key = tag.toLocaleLowerCase();
      if (!seenTags.has(key)) { seenTags.add(key); tags.push(tag); }
    }
  }
  if (libraries.size > 1) error = `라이브러리 폴더는 한 곳만 지정할 수 있습니다: ${[...libraries.values()].map((f) => `${f.projectId}/${f.folderPath}`).join(", ")}`;
  if (!libraries.size && !assets.size && !tags.length && !error) return undefined;
  const library = libraries.size === 1 ? [...libraries.values()][0] : undefined;
  return { projectId: library?.projectId, folderPath: library?.folderPath, tags,
    ...(assets.size ? { assetDestinations: [...assets.values()] } : {}), ...(error ? { error } : {}) };

}

/** 카드의 참조 가운데 다시 돌릴 Comfy(comfyIds)가 낸 자리를 표시한다. 다른 카드도 같은 생성물을 주면 그대로 둔다.
 *  실행하는 동안 자동 저장이 참조를 바꾸므로 누른 순간에 잡아 제출까지 들고 간다 — 글을 쓸 때 본 번호가 그대로 남는다. */
export function generationRefSlots(
  cardId: string,
  cardsById: Map<string, SceneCard>,
  resolvedEdges: SceneEdge[],
  comfyIds: readonly string[],
): GenerationRefSlot[] {
  const refs = cardsById.get(cardId)?.refs || [];
  const comfies = connectedOverlayComfyIds(cardId, cardsById, resolvedEdges, comfyIds)
    .map((id) => cardsById.get(id)!)
    .sort((a, b) => a.y - b.y || a.x - b.x);
  if (!comfies.length) return refs.map((ref) => ({ ref }));
  const rerun = new Set(comfies.map((card) => card.id));
  const others = new Set<string>();
  const kept = new Set<SceneRef>(); // 레퍼런스 카드의 참조는 같은 생성물이어도 New 에 따로 들어간다 — 그 수만큼만 남긴다
  const manual = refs.filter((ref) => !ref.from_card); // 손으로 넣은 같은 파일이 레퍼런스 카드의 몫을 대신한다(reconcileRefs)
  const linked = (id: string) => refs.filter((ref) => ref.from_card && ref.source_gen_id === id && !kept.has(ref));
  const addOther = (card?: SceneCard) => {
    if (!card || rerun.has(card.id)) return;
    if (card.kind === "reference") card.refs?.forEach((own) => {
      const covered = manual.findIndex((ref) => ref.file_path === own.file_path && (ref.source_gen_id || "") === (own.source_gen_id || ""));
      if (covered >= 0) { manual.splice(covered, 1); return; }
      const same = linked(own.source_gen_id || "");
      const exact = same.filter((ref) => ref.file_path === own.file_path && ref.name === own.name);
      const pool = exact.length ? exact : same;
      const comfy = comfies.find((item) => variantIds(item).includes(own.source_gen_id || ""));
      const comfyFirst = !!comfy && (comfy.y - card.y || comfy.x - card.x) < 0;
      const ref = pool[comfyFirst ? pool.length - 1 : 0];
      if (ref) kept.add(ref);
    });
    else if (card.genId || card.genIds?.[0]) others.add((card.genId || card.genIds?.[0]) as string);
  };
  for (const edge of resolvedEdges) {
    if (edge.to !== cardId) continue;
    const source = cardsById.get(edge.from);
    if (source?.kind === "list") listGenItems(collectListInputs(source.id, cardsById, resolvedEdges), cardsById).forEach(addOther);
    else if (source?.kind === "render") collectRenderGenCardIds(source.id, cardsById, resolvedEdges).forEach((id) => addOther(cardsById.get(id)));
    else if (source?.kind === "comfy") comfyResultCards(source).forEach(addOther);
    else addOther(source);
  }
  return refs.map((ref) => {
    const id = ref.from_card ? ref.source_gen_id : undefined;
    if (!id || others.has(id) || kept.has(ref)) return { ref };
    const owner = comfies.find((card) => comfyResultCards(card).some((item) => item.genId === id))
      ?? comfies.find((card) => variantIds(card).includes(id));
    return owner ? { ref, comfyId: owner.id } : { ref };
  });
}

/** 기다리는 Comfy 의 저장된 결과를 그대로 쓸 수 있는가. 하나라도 없으면 rerun(전처럼 모두 다시 실행), 자료가 오는 중이면 loading. */
export function savedComfyState(
  cardId: string,
  comfyIds: readonly string[],
  cardsById: Map<string, SceneCard>,
  resolvedEdges: SceneEdge[],
  genData: Record<string, Generation>,
): "ready" | "loading" | "rerun" {
  // List 는 대표 하나만 줄 수 있어 실제로 넘어가는 결과로 본다
  const sent = new Map<string, string[]>();
  const add = (item: SceneCard) => {
    if (item.kind === "comfy" && item.genId) sent.set(item.id, [...(sent.get(item.id) || []), item.genId]);
  };
  for (const edge of resolvedEdges) {
    if (edge.to !== cardId) continue;
    const source = cardsById.get(edge.from);
    if (source?.kind === "comfy") comfyResultCards(source).forEach(add);
    else if (source?.kind === "list") listGenItems(collectListInputs(source.id, cardsById, resolvedEdges), cardsById, genData).forEach(add);
  }
  let state: "ready" | "rerun" = comfyIds.length ? "ready" : "rerun";
  for (const comfyId of comfyIds) {
    const results = comfyResultCards(cardsById.get(comfyId)!).map((item) => item.genId as string);
    if (!results.length) state = "rerun";
    for (const id of results.length ? sent.get(comfyId) ?? results : []) {
      if (!shownVariantIds({ genIds: [id] }, genData).length) { state = "rerun"; continue; } // 휴지통·없음
      const gen = ownEntry(genData, id);
      if (!gen) return "loading";
      if (!gen.assets?.length) state = "rerun";
    }
  }
  return state;
}

const refType = (ref: SceneRef) => (ref.type === "video" ? "video" : ref.type === "audio" ? "audio" : "image");

/** 글에 쓴 번호가 누른 순간과 다른 자리를 가리키는가. after = 지금 보낼 참조마다 원래 자리(-1 = 새로 붙은 것). */
function refNumbersMoved(text: string, slots: GenerationRefSlot[], after: { type: string; slot: number }[]): boolean {
  const roles = seedanceTokenRoles(text);
  return ([["image", roles.image.keys()], ["video", roles.video], ["audio", roles.audio]] as const).some(([type, numbers]) => {
    const before = slots.flatMap(({ ref }, slot) => (refType(ref) === type ? [slot] : []));
    const now = after.filter((item) => item.type === type);
    return [...numbers].some((n) => before[n - 1] !== undefined && now[n - 1]?.slot !== before[n - 1]);
  });
}

// 생성카드 1개의 모델과 무관한 요청 재료 — 제출(buildSceneGenerationJobInput)과 실행 중 변경 감지 지문
// (cardFingerprint)이 같은 함수를 써서 같은 입력을 본다.
// 호출부가 한 번 resolve한 엣지를 여러 생성카드에 재사용할 수 있도록 이 함수는 resolvedEdges를 받는다.
export function collectSceneGenerationCardInput(
  cardId: string,
  cardsById: Map<string, SceneCard>,
  resolvedEdges: SceneEdge[],
  overlay?: ComfyOutputsById,
  refSlots?: GenerationRefSlot[], // 누른 순간에 잡은 자리. 없으면 지금 카드에서 센다
): SceneGenerationCardInput | null {
  const card = cardsById.get(cardId);
  if (!card || card.kind !== "generation") return null;

  const gatheredText = collectGenText(cardId, cardsById, resolvedEdges, overlay);
  const text = gatheredText.count > 0 ? gatheredText.text : card.prompt || "";
  const owners = new Map<SceneRef, string>();
  const collectedComfyRefs = collectGenRefs(cardId, cardsById, resolvedEdges, overlay, owners);
  // Comfy의 이전 저장 결과가 card.refs에 from_card로 남아 있다. 이번 실행 overlay가 있으면 그 자리를
  // 같은 Comfy의 같은 종류 새 출력으로 교체하고, 더 나온 것은 뒤에 붙인다(글의 번호가 밀리지 않게).
  const slots = refSlots ?? generationRefSlots(cardId, cardsById, resolvedEdges, Object.keys(overlay ?? {}));
  const keptPaths = new Set(slots.flatMap(({ ref, comfyId }) => (comfyId ? [] : [ref.file_path])));
  const fresh = collectedComfyRefs.filter((ref) => !keptPaths.has(ref.file_path));
  const placed = slots.flatMap(({ ref, comfyId }, slot) => {
    if (!comfyId) return [{ ref, slot }];
    const index = fresh.findIndex((item) => owners.get(item) === comfyId && refType(item) === refType(ref));
    return index < 0 ? [] : [{ ref: fresh.splice(index, 1)[0], slot }];
  });
  const sent = [...placed, ...fresh.map((ref) => ({ ref, slot: -1 }))];
  const moved = placed.length < slots.length
    && refNumbersMoved(text, slots, sent.map(({ ref, slot }) => ({ type: refType(ref), slot })));
  const refs: ChipRef[] = sent.map(({ ref }) => ({
    ...assetIdentity(ref),
    file_path: ref.file_path,
    type: refType(ref),
    role: "", // buildSpotlightCreateBody가 최종 @Image/@Video/@Audio 번호를 매긴다.
    name: ref.name ?? "",
    thumb: ref.thumb ?? "",
    source_gen_id: ref.source_gen_id ?? undefined,
  }));
  return {
    refs,
    text,
    assignment: collectSceneGenerationAssignment(cardId, cardsById, resolvedEdges),
    ...(moved ? { refError: "Comfy 결과 수가 줄어 글의 레퍼런스 번호가 달라졌습니다. 번호를 확인한 뒤 다시 생성하세요." } : {}),
  };
}

// ── SVG + 참조 이미지(GPT Image 2.6 은 SVG 에 참조를 못 쓴다 — svgReference) ──
// 모델 노드가 먹이는 생성카드들 중 이미지 참조가 가장 많은 카드의 참조 수. 참조 수는 제출과 같은 함수(collectSceneGenerationCardInput)로 센다.
export function modelNodeImageRefCount(
  nodeId: string,
  cardsById: Map<string, SceneCard>,
  resolvedEdges: SceneEdge[],
  type: string | null = "image",
): number {
  let most = 0;
  for (const edge of resolvedEdges) {
    if (edge.from !== nodeId) continue;
    const target = cardsById.get(edge.to);
    if (target?.kind !== "generation") continue;
    const input = collectSceneGenerationCardInput(target.id, cardsById, resolvedEdges);
    most = Math.max(most, input ? input.refs.filter((ref) => type == null || ref.type === type).length : 0);
  }
  return most;
}

/** 모델 노드를 저장할 때의 옵션 — 길이 칸이 참조 때문에 줄여 보여 준 값(Gemini 참조·시작+끝 10초)과 저장·제출되는 값이 같게 맞춘다. */
export function modelNodeParamsForRefs(
  model: string,
  params: Record<string, string | number | boolean>,
  refs: RefSummary,
): Record<string, string | number | boolean> {
  if (params.duration == null) return params;
  const duration = durationForReferences(model, params.mode, params.duration, refs);
  return duration === params.duration ? params : { ...params, duration: duration as string | number | boolean };
}

/** 모델 노드가 먹이는 생성카드의 레퍼런스 요약(개수·시작/끝 프레임) — 길이 칸 상한에 쓴다(Gemini: 참조·시작+끝 10초, 시작 한 장은 15초).
 *  시작·끝 프레임은 카드 글의 @simage·@eimage 로 읽는다(제출 때 정해지는 것과 같은 규칙). 카드가 여럿이면 레퍼런스가 가장 많은 카드를,
 *  같으면 끝 프레임이 있는 카드를 쓴다(가장 빡빡한 쪽). */
export function modelNodeRefSummary(nodeId: string, cardsById: Map<string, SceneCard>, resolvedEdges: SceneEdge[]): RefSummary {
  let best: RefSummary = NO_REFS;
  for (const edge of resolvedEdges) {
    if (edge.from !== nodeId) continue;
    const target = cardsById.get(edge.to);
    if (target?.kind !== "generation") continue;
    const input = collectSceneGenerationCardInput(target.id, cardsById, resolvedEdges);
    if (!input) continue;
    let start = false;
    let end = false;
    for (const kinds of seedanceTokenRoles(input.text || "").image.values()) {
      start = start || kinds.has("start");
      end = end || kinds.has("end");
    }
    const summary = { count: input.refs.length, start, end };
    if (summary.count > best.count || (summary.count === best.count && summary.end && !best.end)) best = summary;
  }
  return best;
}

// SVG 를 고른 모델 노드 중 연결된 생성카드에 이미지 참조가 붙어 CLI 가 거절할 노드와 그 생성카드. 노드 알약·생성 건너뛰기가 같이 쓴다.
//  svg 가 아닌 노드는 참조를 세지 않고 지나간다(보드가 카드를 움직일 때마다 도는 계산이라 가볍게).
export function svgReferenceConflicts(
  cardsById: Map<string, SceneCard>,
  resolvedEdges: SceneEdge[],
): { modelNodeIds: Set<string>; generationIds: Set<string> } {
  const modelNodeIds = new Set<string>();
  const generationIds = new Set<string>();
  for (const card of cardsById.values()) {
    const cfg = card.kind === "model" ? card.modelCfg : undefined;
    if (!cfg?.model || cfg.params?.output_format !== "svg") continue;
    const count = modelNodeImageRefCount(card.id, cardsById, resolvedEdges);
    if (!isSvgWithReferences(cfg.model, cfg.params as Record<string, string | number | boolean>, count)) continue;
    modelNodeIds.add(card.id);
    for (const edge of resolvedEdges) {
      if (edge.from === card.id && cardsById.get(edge.to)?.kind === "generation") generationIds.add(edge.to);
    }
  }
  return { modelNodeIds, generationIds };
}

function modelNodeCount(
  cardId: string,
  cardsById: Map<string, SceneCard>,
  resolvedEdges: SceneEdge[],
): number {
  return resolvedEdges.filter(
    (edge) => edge.to === cardId && cardsById.get(edge.from)?.kind === "model",
  ).length;
}

// 생성카드의 모델 결정 — 연결 모델 노드가 정확히 1개면 그 설정(노드 우선). 모델 노드가 하나도 없으면 하단
// 프롬프트 모델(fallbackModel)로 대신한다(카드 Generate 바와 같은 규칙). 노드가 2개 이상(모호)이거나 1개인데
// 모델을 고르지 않았으면(노드를 붙인 의도 존중) 폴백하지 않고 null → 호출부가 건너뛴다.
export function resolveSceneGenerationModel(
  cardId: string,
  cardsById: Map<string, SceneCard>,
  resolvedEdges: SceneEdge[],
  fallbackModel?: SceneModelCfg | null,
): SceneGenerationModelChoice | null {
  const nodeCfg = collectGenModel(cardId, cardsById, resolvedEdges);
  if (nodeCfg?.model) {
    return {
      model: nodeCfg.model,
      modelName: nodeCfg.modelName,
      params: { ...(nodeCfg.params || {}) },
      source: "node",
    };
  }
  if (fallbackModel?.model && modelNodeCount(cardId, cardsById, resolvedEdges) === 0) {
    return {
      model: fallbackModel.model,
      modelName: fallbackModel.modelName,
      params: { ...(fallbackModel.params || {}) },
      source: "fallback",
    };
  }
  return null;
}

// 생성 1건의 조립 재료(모델·파라미터·refs·텍스트·배정). 생성카드가 아니거나 모델을 정할 수 없으면 null.
export function buildSceneGenerationJobInput(
  cardId: string,
  cardsById: Map<string, SceneCard>,
  resolvedEdges: SceneEdge[],
  overlay?: ComfyOutputsById,
  fallbackModel?: SceneModelCfg | null,
  refSlots?: GenerationRefSlot[],
): SceneGenerationJobInput | null {
  const chosen = resolveSceneGenerationModel(cardId, cardsById, resolvedEdges, fallbackModel);
  if (!chosen) return null;
  const input = collectSceneGenerationCardInput(cardId, cardsById, resolvedEdges, overlay, refSlots);
  if (!input) return null;
  return {
    cardId,
    model: chosen.model,
    modelSource: chosen.source,
    modelName: chosen.modelName,
    params: chosen.params,
    ...input,
  };
}

function canonicalValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalValue);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, child]) => [key, canonicalValue(child)]),
    );
  }
  return value;
}

// 카드 1개의 실행 중 변경 감지 지문. 모델은 씬 안의 연결 상태만 본다 — 노드 설정(모델·params)과 노드 수
// (0=하단 폴백 대상, 2+=모호). 하단 프롬프트 모델 자체는 씬 밖 상태라 지문에 넣지 않는다(호출부가 실행 시작
// 시점 값을 고정해 제출까지 전달). 모델 노드가 없어도 텍스트·refs·Set 변경은 감지된다.
function cardFingerprint(
  cardId: string,
  cardsById: Map<string, SceneCard>,
  resolvedEdges: SceneEdge[],
  overlay: ComfyOutputsById,
): string | null {
  const input = collectSceneGenerationCardInput(cardId, cardsById, resolvedEdges, overlay);
  if (!input) return null;
  const nodeCfg = collectGenModel(cardId, cardsById, resolvedEdges);
  // thumb는 표시용 캐시 URL이라 제외한다. URL 갱신만으로 유료 실행이 취소되면 안 된다.
  return JSON.stringify(
    canonicalValue({
      model: nodeCfg?.model ?? null,
      params: nodeCfg?.params ?? {},
      modelNodes: modelNodeCount(cardId, cardsById, resolvedEdges),
      text: input.text,
      refs: input.refs.map((ref) => ({
        // 원본 추종 참조는 경로가 곧 입력이다 — 옛 내용 ID 가 경로 바꿈을 가리지 않게.
        file_path: isLiveProjectRef(ref) ? ref.file_path : ref.asset_content_id || ref.file_path,
        type: ref.type,
        name: ref.name,
        source_gen_id: ref.source_gen_id ?? null,
      })),
      assignment: input.assignment ? { ...input.assignment,
        assetDestinations: input.assignment.assetDestinations?.map((d) => ({ identity: d.project_id || d.project, dir: d.dir })) } : null,
    }),
  );
}

// 실제 Comfy 출력값 대신 카드별 고정 표식을 넣는다. 출력 URL·텍스트는 달라도 연결 위치와 순서는
// 동일한 지문이 되고, 워크플로우가 출력 종류를 선언하지 않은 경우에는 보수적으로 media+text 양쪽을 본다.
function markerOverlay(
  comfyIds: readonly string[],
  cardsById: Map<string, SceneCard>,
): ComfyOutputsById {
  const overlay: ComfyOutputsById = {};
  for (const id of comfyIds) {
    const card = cardsById.get(id);
    if (card?.kind !== "comfy") continue;
    const declared = comfyDeclaredKinds(card.comfyCfg?.content);
    const unknown = !declared.media && !declared.text;
    const outputs: ComfyOutputsById[string] = [];
    if (declared.media || unknown) {
      outputs.push({ kind: "image", url: `scene-marker://${encodeURIComponent(id)}/media` });
    }
    if (declared.text || unknown) {
      outputs.push({ kind: "text", text: `__SCENE_COMFY_TEXT_${id}__` });
    }
    overlay[id] = outputs;
  }
  return overlay;
}

function cardsForFingerprint(
  cardsById: Map<string, SceneCard>,
  comfyIds: readonly string[],
  edges: SceneEdge[],
): Map<string, SceneCard> {
  const resolved = resolvePortEdges(cardsById, edges);
  return new Map(
    [...cardsById].map(([id, card]) => {
      if (card.kind === "generation" && card.refs?.length && comfyIds.length) {
        // Comfy 저장 결과는 자동 저장 때 old genId→new genId로 정상 교체된다. 그 Comfy가 낸 연결 ref만 제외하고,
        // 사용자가 직접 넣은 ref(from_card 아님)와 다른 카드도 주는 ref(그 연결이 끊기면 알아채야 한다)는 보존한다.
        const refs = generationRefSlots(id, cardsById, resolved, comfyIds).flatMap(({ ref, comfyId }) => (comfyId ? [] : [ref]));
        return [id, refs.length === card.refs.length ? card : { ...card, refs }] as const;
      }
      if (card.kind !== "comfy") return [id, card] as const;
      // 자동 저장이 붙이는 genId/genIds와 런타임 결과·상태는 정상 실행 중에도 바뀐다.
      // 워크플로 설정·이름·paramValues는 보존하고 결과 캐시만 제거한다.
      return [
        id,
        {
          ...card,
          genId: null,
          genIds: [],
          comfyCfg: card.comfyCfg
            ? {
                ...card.comfyCfg,
                output: null,
                outputs: [],
                status: "idle" as const,
                error: null,
              }
            : undefined,
        },
      ] as const;
    }),
  );
}

export function captureSceneGenerationInputSnapshot(
  generationIds: readonly string[],
  comfyIds: readonly string[],
  cardsById: Map<string, SceneCard>,
  edges: SceneEdge[],
): SceneGenerationInputSnapshot {
  const normalizedGenerationIds = [...new Set(generationIds)].sort();
  const normalizedComfyIds = [...new Set(comfyIds)].sort();
  const fingerprintCards = cardsForFingerprint(cardsById, normalizedComfyIds, edges);
  const resolved = resolvePortEdges(fingerprintCards, edges);
  const emptyOverlay: ComfyOutputsById = {};
  const dynamicOverlay = markerOverlay(normalizedComfyIds, fingerprintCards);
  const fingerprints: Record<string, string | null> = {};

  for (const cardId of normalizedGenerationIds) {
    const withoutRuntimeOutputs = cardFingerprint(cardId, fingerprintCards, resolved, emptyOverlay);
    const withDynamicMarkers = cardFingerprint(cardId, fingerprintCards, resolved, dynamicOverlay);
    fingerprints[cardId] = JSON.stringify([withoutRuntimeOutputs, withDynamicMarkers]);
  }
  return {
    generationIds: normalizedGenerationIds,
    comfyIds: normalizedComfyIds,
    fingerprints,
  };
}

export function isSceneGenerationInputSnapshotCurrent(
  snapshot: SceneGenerationInputSnapshot,
  cardsById: Map<string, SceneCard>,
  edges: SceneEdge[],
): boolean {
  const current = captureSceneGenerationInputSnapshot(
    snapshot.generationIds,
    snapshot.comfyIds,
    cardsById,
    edges,
  );
  return JSON.stringify(current) === JSON.stringify(snapshot);
}
