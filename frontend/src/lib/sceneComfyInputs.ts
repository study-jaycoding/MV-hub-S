import { generationForCard } from "./sceneMedia";
import { comfyGroupPlanError, comfyNodeBindings } from "./comfyWorkflow";
import { comfyRoleBindings, comfyInputNodesError, comfyInputNodeIdentity, comfyInputNodeName, comfyDisplayInputNodes, comfyInputNodeKey, comfyPhysicalInputKeys, comfyPromptKeys, comfySavedLayout, comfyContentKey, comfyPositionedNodes, layoutComfyWorkflow, comfyLayoutShape, COMFY_INPUT_NODE } from "./comfyWorkflow";
// Comfy 노드 실행 입력(미디어·연결텍스트) 수집 — SceneBoard 에서 분리한 순수 로직(React·ref 무관, 인자만으로 계산).
//  실행부(runComfyRaw)가 cards/edges/genData/refParents 를 넘기면 그대로 계산한다. 테스트 대상.
import { ownEntry } from "./ownEntry";
import { collectSceneGenerationAssignment } from "./sceneGenerationInputs";
import {
  collectListInputs,
  incomingTextOf,
  comfyTextDriveKeys,
  comfyTextKeys,
  comfyLegacyRoleConfig,
  comfyBoundTextOf as boundTextOf,
  comfyBound,
  resolveEdgeRole,
  resolvePortEdges,
  comfyInputPorts,
  sceneEdgeKey,
  comfyMediaSlots,
  comfyMultimodalSlots,
  comfyDeclaredKinds,
  resolveInputSourceId,
  listGenItems,
  type ComfyOutputsById,
} from "./sceneEdges";
import { refMediaType, refMediaSrc, mediaFileName } from "./sceneMedia";
import { isShownVariant, variantIds, uid, type SceneCard, type SceneComfyCfg, type SceneEdge, type SceneRef } from "./scenes";
import type { Generation } from "../types";
import { assetIdentity, isLiveProjectRef, type AssetReferenceIdentity } from "../shared/contracts/assets";
import { sha256Js } from "./editShare";
import type { ComfyCardRuns } from "./comfyRunState";
import type { Scene } from "./scenes";
import { overLimitItems } from "./spotlightPromptConfig";
import { assertComfyPublicWorkflow, COMFY_PUBLIC_INPUT_MESSAGE } from "./comfyWorkflow";
import { cleanComfyCutLinks, comfyCutKeys, comfyCutStatus, comfyRunContent, comfyCutGraph, comfyInactiveSources, comfyFileValues, comfyMetadataFor, comfyUnappliedValueKeys, resolveComfyInputs, cleanComfyInputRoles, isComfyInputKey, isComfySourceIndex, parseComfyWorkflow, type ComfyMetadata } from "./comfyWorkflow";

// 화면에 보일 이름 — 파일 경로가 있으면 그 마지막 조각(파일 이름엔 # 이 들어갈 수 있어 그대로), 없으면 주소의 마지막 조각
//  (주소만 물음표·# 뒤를 뺀다 — 2A-1 합의 지적). 둘 다 없으면 빈 글자.
const lastPart = (value: string) => value.split(/[\\/|]/).filter(Boolean).pop() || "";
const fileLabel = (path?: string, url?: string) => path ? lastPart(path) : lastPart((url || "").split(/[?#]/)[0]);

export interface ComfyMediaInput extends AssetReferenceIdentity {
  type: "image" | "video" | "audio";
  url: string;
  name: string; // 업로드 파일 이름(image1.png 식 — 서버가 잡 ID·순번을 앞에 붙인다)
  label?: string; // 화면에 보일 원래 이름(레퍼런스 이름·파일 이름) — 요청에는 싣지 않는다
  source_gen_id?: string | null;
  target?: { node_id: string; field: string; group?: never } | { node_id: string; group: string; field?: never };
  comfySourceIndex?: number;
}

export interface PreparedSceneComfyInputs {
  destination?: ComfySetDestination;
  media: ComfyMediaInput[];
  drivenParamValues: Record<string, string | number | boolean>;
  textParamKeys: string[];
  // URL 해소 상태와 무관한 사용자 입력 지문. pending 생성물이 완료되어 URL만 생기는 경우에는 바뀌지 않는다.
  inputFingerprint: string;
}

export interface ComfySetDestination {
  project_id: string | null;
  project_from_set?: boolean; // false면 SET 대신 실행 시작 프로젝트를 썼으므로 공간 일치 검사에서 제외한다.
  folder_path: string | null;
  tags: string[];
}

export function comfySetDestination(cardId: string, cards: SceneCard[], edges: SceneEdge[], projectId?: string): ComfySetDestination | undefined {
  const map = new Map(cards.map(card => [card.id, card]));
  const resolved = resolvePortEdges(map, edges);
  const assignment = collectSceneGenerationAssignment(cardId, map, resolved);
  if (!assignment && !resolved.some(edge => edge.to === cardId &&
      (map.get(edge.from)?.kind === "set" || (map.get(edge.from)?.kind === "list" &&
        collectListInputs(edge.from, map, resolved).kind === "set")))) return;
  return { project_id: assignment?.projectId || projectId || null,
    ...(!assignment?.projectId && projectId ? { project_from_set: false } : {}),
    folder_path: assignment?.folderPath?.trim().replace(/\\/g, "/").replace(/\/+/g, "/").replace(/\/$/, "") || null,
    tags: [...(assignment?.tags || [])] };
}

export function sameComfyParamValues(
  left: Record<string, string | number | boolean> | undefined,
  right: Record<string, string | number | boolean>,
): boolean {
  const actual = left || {};
  const leftKeys = Object.keys(actual);
  const rightKeys = Object.keys(right);
  return (
    leftKeys.length === rightKeys.length &&
    rightKeys.every(
      (key) => Object.prototype.hasOwnProperty.call(actual, key) && actual[key] === right[key],
    )
  );
}

export function samePreparedSceneComfyInputs(
  left: PreparedSceneComfyInputs,
  right: PreparedSceneComfyInputs,
): boolean {
  // 메타 재조회로 배정 순서가 달라져도 받은 파일을 옛 목적에 제출하지 않는다.
  return left.inputFingerprint === right.inputFingerprint
    && ((!left.media.some(item => item.target) && !right.media.some(item => item.target))
      || JSON.stringify(left.media.map(item => item.target ?? null)) === JSON.stringify(right.media.map(item => item.target ?? null)));
}

function stableParamValues(values: Record<string, string | number | boolean>): [string, string | number | boolean][] {
  return Object.keys(values)
    .sort()
    .map((key) => [key, values[key]]);
}

// target에서 상류로 이어지는 실제 입력 그래프만 걷는다. 출력 URL·런타임 status는 의도적으로 넣지 않는다.
// 이 지문은 엣지/포트 구조, 리스트 순서, 선택한 generation 변형, 레퍼런스 식별자, 연결 텍스트 값,
// 상류 Comfy 실행 번호를 비교하기 위한 것이다.
function inputGraphFingerprint(
  cardId: string,
  cards: SceneCard[],
  edges: SceneEdge[],
  drivenParamValues: Record<string, string | number | boolean>,
  textParamKeys: string[],
  cardRuns?: ComfyCardRuns,
): string {
  const byId = new Map(cards.map((card) => [card.id, card] as const));
  const cfg = byId.get(cardId)?.comfyCfg;
  const bound = comfyBound(cfg);
  const relevantIds = new Set<string>([cardId]);
  const relevantEdges: SceneEdge[] = [];
  const queue = [cardId];
  while (queue.length) {
    const targetId = queue.shift() as string;
    for (const edge of edges) {
      if (edge.to !== targetId) continue;
      relevantEdges.push(edge);
      if (!relevantIds.has(edge.from)) {
        relevantIds.add(edge.from);
        queue.push(edge.from);
      }
    }
    const target = byId.get(targetId);
    if (target?.kind === "input" && target.channel && !relevantIds.has(target.channel)) {
      relevantIds.add(target.channel);
      queue.push(target.channel);
    }
  }
  const cardState = [...relevantIds]
    .sort()
    .map((id) => {
      const card = byId.get(id);
      if (!card) return { id, missing: true };
      if (card.kind === "reference")
        return {
          id,
          kind: card.kind,
          refs: (card.refs || []).map((ref) => ({
            type: ref.type,
            // 원본 추종 참조는 경로가 곧 입력이다 — 옛 내용 ID 가 경로 바꿈을 가리지 않게.
            file_path: isLiveProjectRef(ref) ? ref.file_path : ref.asset_content_id || ref.file_path,
            source_gen_id: ref.source_gen_id || null,
          })),
        };
      if (card.kind === "generation" || card.kind === "kt")
        return {
          id,
          kind: card.kind,
          selected_gen_id: card.genId || null,
          variants: variantIds(card),
        };
      if (card.kind === "comfy")
        return {
          id,
          kind: card.kind,
          content: card.comfyCfg?.content || "",
          ...(comfyNodeBindings(card.comfyCfg) ? comfyInputNodeIdentity(card.comfyCfg) : {}),
          ...(card.comfyCfg?.inputGroupPlan !== undefined ? { inputGroupPlan: card.comfyCfg.inputGroupPlan } : {}),
          ...(card.comfyCfg?.cutLinks !== undefined ? { cutLinks: cleanComfyCutLinks(card.comfyCfg.cutLinks, card.comfyCfg.content) } : {}),
          paramValues: stableParamValues(card.comfyCfg?.paramValues || {}),
          executionId: id === cardId ? null : cardRuns ? cardRuns[id]?.groupId || null : card.comfyCfg?.runId || null,
          // 실행할 카드의 점만 — 상류 Comfy 의 점은 이 카드 입력이 아니다(리뷰 재확인 낮음 3).
          ...(bound && id === cardId ? { exposedMediaInputs: comfyMediaSlots(card.comfyCfg).filter(slot => comfyRoleBindings(cfg)
            ? cfg.inputRoles?.[slot.key] === "multimodal" : cfg?.paramExposed?.includes(slot.key)).map(slot => slot.key),
            ...(comfyRoleBindings(cfg) ? { inputRoles: Object.entries(cleanComfyInputRoles(cfg.inputRoles)).sort(([a], [b]) => a.localeCompare(b)) } : {}) } : {}),
        };
      if (card.kind === "text" || card.kind === "output")
        return { id, kind: card.kind, text: card.text || "" };
      if (card.kind === "input") return { id, kind: card.kind, channel: card.channel || null };
      // 리스트의 ▼ 개별 펼침·결과 손 순서·눈 끈 결과도 입력이다 — 비었을 때는 넣지 않아 옛 지문이 그대로다
      const split = card.kind === "list" ? {
        ...(card.listSplit?.length ? { listSplit: [...card.listSplit].sort() } : {}),
        ...(card.listResultOrder?.length ? { listResultOrder: card.listResultOrder } : {}),
        ...(card.listHidden?.length ? { listHidden: [...card.listHidden].sort() } : {}),
      } : {};
      if (card.kind === "list" && (bound || Object.keys(split).length))
        return { id, kind: card.kind, ...(bound ? { listOrder: card.listOrder || [] } : {}), ...split };
      return { id, kind: card.kind };
    });
  // order가 없으면 실행 입력 수집과 같은 y→x 순서를 비교한다. 좌표값 자체가 아니라 순서만 반영한다.
  const edgeState = [...relevantEdges]
    .map((edge, index) => ({ edge, index, source: byId.get(edge.from) }))
    .sort((a, b) => {
      if (a.edge.to !== b.edge.to) return a.edge.to.localeCompare(b.edge.to);
      const ao = a.edge.order;
      const bo = b.edge.order;
      if (ao != null && bo != null && ao !== bo) return ao - bo;
      if (ao != null && (!bound || bo == null)) return -1;
      if (bo != null && (!bound || ao == null)) return 1;
      if (bound && ["list", "render"].includes(byId.get(a.edge.to)?.kind || "")) return a.index - b.index;
      const ay = a.source?.y || 0;
      const by = b.source?.y || 0;
      if (ay !== by) return ay - by;
      const ax = a.source?.x || 0;
      const bx = b.source?.x || 0;
      if (ax !== bx) return ax - bx;
      return a.index - b.index;
    })
    .map(({ edge }) => ({
      from: edge.from,
      to: edge.to,
      role: edge.role || null,
      order: edge.order ?? null,
      ...(edge.comfyInput !== undefined ? { comfyInput: edge.comfyInput } : {}),
      ...(edge.comfySourceIndex !== undefined ? { comfySourceIndex: edge.comfySourceIndex } : {}),
    }));
  return JSON.stringify({
    destination: comfySetDestination(cardId, cards, edges),
    edges: edgeState,
    cards: cardState,
    drivenParamValues: stableParamValues(drivenParamValues),
    textParamKeys,
    // 수집기는 목적 카드의 미디어를 y→x로 읽는다(edge.order와 무관). 좌표값 대신 그 순서만 담는다.
    ...(bound ? { mediaOrder: [...resolvePortEdges(byId, relevantEdges, !comfyRoleBindings(cfg))].filter(edge => edge.to === cardId)
      .sort((a, b) => (byId.get(a.from)?.y || 0) - (byId.get(b.from)?.y || 0)
        || (byId.get(a.from)?.x || 0) - (byId.get(b.from)?.x || 0)).map(sceneEdgeKey), inputBindingVersion: cfg?.inputBindingVersion } : {}),
  });
}

// comfy 노드에 '텍스트가 연결돼 있는지' — 내용 유무와 무관하게 연결 존재만 본다(ComfyUI 처럼 연결되면 위젯 비활성).
//  resolveEdgeRole 로 들어오는 엣지 중 텍스트 역할이 하나라도 있으면 true.
export function hasTextConnection(
  cardId: string,
  map: Map<string, SceneCard>,
  es: SceneEdge[],
  refParents: Record<string, string[]>,
): boolean {
  return es.some((e) => e.to === cardId && resolveEdgeRole(e, map, refParents, es) === "text");
}


// 목적별로 비교하되 같은 묶음 안의 순서와 자산 개수는 유지한다.
function comfyAssignmentState(result: ReturnType<typeof comfyMediaAssignmentLegacy>) {
  const targets = new Map<string, unknown[]>();
  for (const item of result.media) {
    const key = JSON.stringify(item.target ?? null), list = targets.get(key) ?? [];
    list.push([item.type, item.url, item.source_gen_id ?? null, assetIdentity(item)]); targets.set(key, list);
  }
  return {
    media: [...targets].sort(([a], [b]) => a.localeCompare(b)),
    extras: result.extras.map(item => [item.reason === "묶음 선택 필요" ? "group-selection" : "overflow", item.type, item.url, item.source_gen_id ?? null, assetIdentity(item)]),
    over: result.over?.map(item => [item.count, item.max]) ?? null, selectionNeeded: result.selectionNeeded, issues: result.issues,
    selectionTargets: result.selectionNeeded ? result.rows.filter(row => row.group).map(row => [row.roleKey, row.type, row.capacity]) : [],
  };
}

/** 명시 편집 때만 부른다. K7: 미디어는 자동 선 유지, 글만 목적 칸으로 전환한다. */
export function upgradeComfyInputBindings(cardId: string, cards: SceneCard[], edges: SceneEdge[], _genData: Record<string, Generation>, preserveAssignmentErrors = false) {
  const map = new Map(cards.map(card => [card.id, card]));
  const card = map.get(cardId);
  if (!card?.comfyCfg) throw new Error("Comfy 카드를 찾을 수 없습니다");
  if (card.comfyCfg.inputBindingVersion === 2) return { cfg: card.comfyCfg, edges };
  if ((card.comfyCfg.inputBindingVersion !== undefined && card.comfyCfg.inputBindingVersion !== 1) || card.comfyCfg.inputRoles !== undefined)
    throw new Error("지원하지 않는 입력 버전입니다 — 카드의 입력을 확인하세요");
  const previous = card.comfyCfg;
  const textKeys = [...comfyTextDriveKeys(previous.params, previous.content)];
  const slots = comfyMediaSlots(previous);
  const legacy = comfyLegacyRoleConfig(previous);
  const inputRoles = { ...legacy.inputRoles };
  // v1 자동 입력의 후보도 표시해야 기존 실행 배정을 보존할 수 있다.
  if (previous.inputBindingVersion === 1 && edges.some(edge => edge.to === cardId && edge.role !== "set" && !edge.comfyInput))
    for (const slot of slots) inputRoles[slot.key] = "multimodal";
  const cfg = { ...previous, inputBindingVersion: 2, inputRoles,
    paramExposed: (previous.paramExposed || []).filter(key => !inputRoles[key]),
    params: legacy.params };
  const resolvedEdges = resolvePortEdges(map, edges);
  if (edges.some(edge => edge.to === cardId && map.get(edge.from)?.kind === "input" && !resolveInputSourceId(edge.from, map, edges)))
    throw new Error("옛 입력의 대응을 아직 알 수 없습니다 — 입력을 준비하거나 선을 끊은 뒤 다시 편집하세요");
  const incoming = resolvedEdges.filter(edge => edge.to === cardId).sort((a, b) => (map.get(a.from)?.y || 0) - (map.get(b.from)?.y || 0)
    || (map.get(a.from)?.x || 0) - (map.get(b.from)?.x || 0));
  if (incoming.length !== edges.filter(edge => edge.to === cardId).length)
    throw new Error("입력 선이 겹치거나 해석되지 않아 전환하지 않았습니다 — 선을 정리한 뒤 다시 연결하세요");
  const converted: SceneEdge[] = [];
  for (const resolved of incoming) {
    const edge = edges.find(item => item.id === resolved.id)!;
    if (edge.role === "set" || map.get(resolved.from)?.kind === "set") { converted.push(edge); continue; }
    if (previous.inputBindingVersion === 1) {
      if (edge.comfyInput && textKeys.includes(edge.comfyInput)) { converted.push(edge); continue; }
      const automatic = { ...edge, role: "ref" as const };
      delete automatic.comfyInput;
      delete automatic.comfySourceIndex;
      converted.push(automatic);
      continue;
    }
    const source = map.get(resolved.from);
    // K7: 출력 전 Comfy도 레퍼런스 선을 그대로 전환한다. 글 출력/글 선언이 있는 경우만 글로 본다.
    const pendingComfy = source?.kind === "comfy" && !source.comfyCfg?.outputs?.length
      && !comfyDeclaredKinds(source.comfyCfg?.content).text;
    if (edge.role === "text" || (edge.role !== "ref" && !pendingComfy && resolveEdgeRole(resolved, map, {}, resolvedEdges) === "text")) {
      if (textKeys.some(key => converted.some(item => item.comfyInput === key)))
        throw new Error("옛 글 입력이 둘 이상입니다 — 한 목적 칸에 넣을 글을 하나로 정한 뒤 다시 편집하세요");
      for (const key of textKeys) converted.push({ ...edge, id: converted.some(item => item.id === edge.id) ? uid() : edge.id, comfyInput: key });
    } else {
      const automatic = { ...edge, role: "ref" as const };
      delete automatic.comfyInput;
      delete automatic.comfySourceIndex;
      converted.push(automatic);
    }
  }
  const valid = new Set(comfyInputPorts(cfg).map(port => port.key));
  if (converted.some(edge => edge.comfyInput !== undefined && !valid.has(edge.comfyInput)))
    throw new Error("옛 입력의 목적 칸을 안전하게 전환할 수 없습니다 — 입력점을 다시 확인하세요");
  const nextEdges = [...edges.filter(edge => edge.to !== cardId), ...converted];
  if (previous.inputBindingVersion === 1) {
    try {
      const before = comfyMediaAssignment(cardId, cards, edges, _genData, undefined, !preserveAssignmentErrors);
      const after = comfyMediaAssignment(cardId, cards.map(item => item.id === cardId ? { ...item, comfyCfg: cfg } : item), nextEdges, _genData, undefined, !preserveAssignmentErrors);
      const assigned = (media: ComfyMediaInput[]) => media.map(item => [item.target?.node_id, item.target?.field, item.url, item.source_gen_id ?? null, assetIdentity(item)])
        .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
      if (preserveAssignmentErrors ? JSON.stringify(comfyAssignmentState(before)) !== JSON.stringify(comfyAssignmentState(after))
        : JSON.stringify(assigned(before.media)) !== JSON.stringify(assigned(after.media))) throw new Error("입력 배정이 달라집니다");
    } catch {
      throw new Error("v1 입력을 손실 없이 옮길 수 없어 전환하지 않았습니다 — 미디어 선을 끊고 역할을 고른 뒤 다시 연결하세요");
    }
  }
  return { cfg, edges: nextEdges };
}

// comfy 노드로 들어오는 레퍼런스/생성물/상류comfy/리스트를 이미지·영상 입력 슬롯 목록으로 수집(y→x 순).
/** 각 Ref는 자기 칸만 기존 배정기에 전달한다. */
export function comfyMediaAssignment(
  comfyId: string, cards: SceneCard[], edges: SceneEdge[], genData: Record<string, Generation>,
  overlay?: ComfyOutputsById, strict = false, metadata?: ComfyMetadata,
): ReturnType<typeof comfyMediaAssignmentLegacy> {
  const cfg = cards.find(card => card.id === comfyId)?.comfyCfg;
  if (!comfyNodeBindings(cfg)) return comfyMediaAssignmentLegacy(comfyId, cards, edges, genData, overlay, strict, metadata);
  const error = comfyInputNodesError(cfg) || comfyGroupPlanError(cfg, metadata ?? comfyMetadataFor(cfg.content));
  if (error && strict) throw new Error(error);
  const empty = comfyMediaAssignmentLegacy(comfyId, cards.map(card => card.id === comfyId ? { ...card, comfyCfg: { ...cfg, inputBindingVersion: 2, inputRoles: {} } } : card), edges.filter(edge => edge.to !== comfyId), genData, overlay, false, metadata);
  if (error) return { ...empty, error };
  const refs = cfg.inputNodes!.filter(node => node.kind === "ref");
  const assignments = refs.map((node, index) => {
    const inputRoles = Object.fromEntries(Object.entries(cfg.inputRoles!).filter(([key]) => cfg.inputNodeOf![key] === node.id));
    const local = { ...cfg, inputBindingVersion: 2, inputRoles };
    delete local.inputNodes; delete local.inputNodeOf;
    const localCards = cards.map(card => card.id === comfyId ? { ...card, comfyCfg: local } : card);
    const localEdges = edges.filter(edge => edge.to !== comfyId || edge.comfyInput === comfyInputNodeKey(node)).map(edge => edge.to === comfyId ? { ...edge, comfyInput: undefined, role: "ref" as const } : edge);
    const assignment = comfyMediaAssignmentLegacy(comfyId, localCards, localEdges, genData, overlay, false, metadata);
    const reason = assignment.error || assignment.overflowReason;
    const name = comfyInputNodeName(node, index);
    if (strict && reason) throw new Error(`${name} · ${reason}`);
    return { ...assignment, error: assignment.error ? `${name} · ${assignment.error}` : undefined,
      overflowReason: assignment.overflowReason ? `${name} · ${assignment.overflowReason}` : undefined };
  });
  return { ...empty, media: assignments.flatMap(item => item.media), rows: assignments.flatMap(item => item.rows), extras: assignments.flatMap(item => item.extras),
    counts: { image: assignments.reduce((sum, item) => sum + item.counts.image, 0), video: assignments.reduce((sum, item) => sum + item.counts.video, 0), audio: assignments.reduce((sum, item) => sum + item.counts.audio, 0) },
    error: assignments.find(item => item.error)?.error, overflowReason: assignments.find(item => item.overflowReason)?.overflowReason,
    selectionNeeded: assignments.some(item => item.selectionNeeded), issues: assignments.flatMap(item => item.issues),
    over: assignments.some(item => item.over) ? assignments.flatMap(item => item.over ?? []) : null };
}

/** 전환만의 배정을 비교한 뒤 요청한 편집을 적용한다. */
export function upgradeComfyInputNodes(cardId: string, cards: SceneCard[], edges: SceneEdge[], genData: Record<string, Generation>) {
  const previous = cards.find(card => card.id === cardId)?.comfyCfg;
  if (!previous) throw new Error("Comfy 카드를 찾을 수 없습니다");
  const error = comfyInputNodesError(previous);
  if (error) throw new Error(error);
  if (comfyNodeBindings(previous)) return { cfg: previous, edges, nodeIds: new Map<string, string>() };
  const metadata = comfyMetadataFor(previous.content);
  const graph = parseComfyWorkflow(previous.content || "");
  if (!metadata || !Object.keys(metadata).length) throw new Error("현재 노드 정보가 필요합니다");
  const upgraded = upgradeComfyInputBindings(cardId, cards, edges, genData, true);
  const roleNodeIds = new Set(Object.keys(upgraded.cfg.inputRoles ?? {}).map(key => key.split("|")[0]));
  if (graph.nodes.some(node => roleNodeIds.has(node.id) && (!ownEntry(metadata, node.classType) || ownEntry(metadata, node.classType)?.incomplete)))
    throw new Error("현재 노드 정보가 필요합니다");
  const positioned = comfyPositionedNodes(layoutComfyWorkflow(comfyLayoutShape(comfyCutGraph(previous, metadata), metadata)),
    comfySavedLayout(previous.insideLayout, comfyContentKey(previous.content || "")));
  const left = Math.min(0, ...positioned.map(node => node.x)) - COMFY_INPUT_NODE.offsetX;
  const derived = comfyDisplayInputNodes(upgraded.cfg, left, metadata);
  if (!derived.some(node => node.kind === "ref") && upgraded.edges.some(edge => edge.to === cardId && !edge.comfyInput && edge.role !== "set"))
    derived.unshift({ id: "$ref", kind: "ref", x: left, y: 0 });
  const nodeIds = new Map(derived.map(node => [node.id, uid().replace(/[^A-Za-z0-9_-]/g, "").slice(0, 32)]));
  const inputNodes = derived.map(node => ({ ...node, id: nodeIds.get(node.id)! }));
  const prompts = [...comfyPromptKeys(upgraded.cfg, metadata)];
  const inputNodeOf = Object.fromEntries(Object.entries(upgraded.cfg.inputRoles || {}).map(([key, role]) => {
    const index = prompts.indexOf(key);
    let owner = nodeIds.get(role === "multimodal" ? "$ref" : index > 0 ? `$text${index + 1}` : "$text");
    // 무효 역할도 전환 후보에서 보존해야 메타 복구 뒤 해제할 수 있다. 유효 Text 번호에는 끼우지 않는다.
    if (role === "prompt" && index < 0) {
      owner = uid().replace(/[^A-Za-z0-9_-]/g, "").slice(0, 32);
      inputNodes.push({ id: owner, kind: "text", x: left, y: (inputNodes.filter(node => node.kind === "text").length + 1) * COMFY_INPUT_NODE.gap });
    }
    return [key, owner!];
  }));
  const cfg: SceneComfyCfg = { ...upgraded.cfg, inputBindingVersion: 3, inputNodes, inputNodeOf };
  if (cfg.insideLayout?.inputs) {
    cfg.insideLayout = { ...cfg.insideLayout };
    cfg.insideLayout.inputs = {};
  }
  const nextEdges = upgraded.edges.map(edge => {
    if (edge.to !== cardId || edge.role === "set" || edge.comfyInput === "$set") return edge;
    if (edge.comfyInput && (upgraded.cfg.inputRoles?.[edge.comfyInput] !== "prompt" || !inputNodeOf[edge.comfyInput]))
      throw new Error("옛 입력 선의 목적이 Prompt 칸이 아닙니다 — 입력점을 확인하세요");
    return { ...edge, comfyInput: edge.comfyInput ? `$text|${inputNodeOf[edge.comfyInput]}` : `$ref|${nodeIds.get("$ref")}` };
  });
  const nextCards = cards.map(card => card.id === cardId ? { ...card, comfyCfg: cfg } : card);
  const baselineCards = cards.map(card => card.id === cardId ? { ...card, comfyCfg: upgraded.cfg } : card);
  const before = comfyMediaAssignment(cardId, baselineCards, upgraded.edges, genData);
  const after = comfyMediaAssignment(cardId, nextCards, nextEdges, genData);
  const text = (cs: SceneCard[], es: SceneEdge[], config: SceneComfyCfg) => {
    const values = driveTextParams(cardId, config.paramValues || {}, config.params, cs, es, {});
    const map = new Map(cs.map(card => [card.id, card]));
    const resolved = resolvePortEdges(map, es);
    return [...comfyTextKeys(config)].sort().map(key => [key, values[key] ?? comfyFileValues(graph)[key],
      resolved.find(edge => edge.to === cardId && edge.comfyInput === (comfyNodeBindings(config) ? `$text|${config.inputNodeOf?.[key]}` : key))?.from ?? null]);
  };
  if (JSON.stringify(comfyAssignmentState(before)) !== JSON.stringify(comfyAssignmentState(after))
    || JSON.stringify(text(baselineCards, upgraded.edges, upgraded.cfg)) !== JSON.stringify(text(nextCards, nextEdges, cfg)))
    throw new Error("입력 배정이 달라져 전환하지 않았습니다 — 입력을 확인하세요");
  return { cfg, edges: nextEdges, nodeIds };
}

function comfyMediaAssignmentLegacy(
  comfyId: string,
  cards: SceneCard[],
  edges: SceneEdge[],
  genData: Record<string, Generation>,
  overlay?: ComfyOutputsById,
  strict = false,
  metadata?: ComfyMetadata,
) {
  if (strict) metadata = undefined; // 표시 기억은 실행 검사에 쓰지 않는다.
  const cardsById = new Map(cards.map((c) => [c.id, c] as const));
  const cfg = cardsById.get(comfyId)?.comfyCfg;
  const resolved = resolvePortEdges(cardsById, edges, true, content => content === cfg?.content ? metadata ?? comfyMetadataFor(content) : comfyMetadataFor(content));
  const srcs = resolved
    .filter((e) => e.to === comfyId)
    .map((e) => ({ e, s: cardsById.get(e.from) }))
    .filter((item): item is { e: SceneEdge; s: SceneCard } => !!item.s)
    .sort((a, b) => (a.s.y !== b.s.y ? a.s.y - b.s.y : a.s.x - b.s.x));
  const bound = comfyBound(cfg);
  const v2 = comfyRoleBindings(cfg);
  const ports = bound ? comfyInputPorts(cfg, metadata) : [];
  const slots = bound ? v2 ? comfyMultimodalSlots(cfg, metadata) : comfyMediaSlots(cfg).map(slot => ({ ...slot, capacity: 1, group: undefined, fields: undefined, cutFields: undefined })) : [];
  const rows = slots.filter(slot => !slot.group || slot.capacity > 0).map(slot => ({ ...slot, roleKey: slot.key, key: slot.group ? `${slot.key.split("|")[0]}|${slot.fields![0]}` : slot.key, mode: "파일 그대로" as "파일 그대로" | "자동" | "고정", item: undefined as ComfyMediaInput | undefined }));
  const automatic: ComfyMediaInput[] = [];
  const extras: (ComfyMediaInput & { reason?: "수량 초과" | "묶음 선택 필요" })[] = [];
  const counts = { image: 0, video: 0, audio: 0 };
  const fixedKeys = new Set(slots.filter(slot => !v2 && cfg?.paramExposed?.includes(slot.key)).map(slot => slot.key));
  for (const slot of slots) if (fixedKeys.has(slot.key) && (slot.type === "image" || slot.type === "video" || slot.type === "audio")) counts[slot.type]++;
  let error: string | undefined;
  const issues: { kind: string; key?: string; source?: string }[] = [];
  const fail = (message: string, kind: string, key?: string, source?: string) => { error ??= message; issues.push({ kind, key, source }); };
  const out: ComfyMediaInput[] = [];
  const pushRef = (r: SceneRef) => {
    const mt = refMediaType(r);
    if (mt === "audio" && !bound) return; // 옛 요청은 소리를 보내지 않는다.
    // 원본 추종 판정은 URL 로 바꾸기 전의 원래 참조로 한다 — live 면 서버가 대조할 옛 내용 ID 를 싣지 않는다.
    const identity = isLiveProjectRef(r) ? { ...assetIdentity(r), asset_content_id: undefined } : assetIdentity(r);
    const url = refMediaSrc(r);
    if (!url && strict && !bound) throw new Error("연결된 미디어를 아직 얻지 못했습니다");
    if (!url && !bound) return;
    // 레퍼런스가 생성물에서 온 것이면 그 gid 를 계보용으로 전달(source_gen_id).
    out.push({ ...identity, type: mt, url: url || "", name: mediaFileName(r.name || url || "", mt, out.length + 1),
      label: r.name || fileLabel(r.file_path, url), source_gen_id: r.source_gen_id });
  };
  const pushGen = (gc?: SceneCard) => {
    const gid = gc?.genId || (gc ? variantIds(gc)[0] : undefined);
    const a = generationForCard(gc, gid ? ownEntry(genData, gid) : undefined)?.assets?.[0];
    const raw = a?.asset_content_id ? a.file_path : a?.source_url || a?.file_path;
    const url = raw ? refMediaSrc({ file_path: raw, type: a?.type || "image" }) : undefined;
    if (!url && strict && !bound) throw new Error("연결된 생성물 미디어를 아직 얻지 못했습니다");
    if (!url && !bound) return;
    const type = bound && a?.type === "audio" ? "audio" : a?.type === "video" ? "video" : "image";
    out.push({ ...(a ? assetIdentity(a) : {}), type, url: url || "", name: mediaFileName(url || "", type, out.length + 1),
      label: fileLabel(a?.file_path, url), source_gen_id: gid });
  };
  const pushComfy = (card: SceneCard, fromList = false) => {
    const outputs = overlay ? overlay[card.id] || [] : card.comfyCfg?.outputs || [];
    for (const output of outputs) {
      if (output.kind !== "image" && output.kind !== "video") continue;
      const gid = "saved_generation_id" in output ? output.saved_generation_id : undefined;
      // Comfy 입력은 출력 순서대로 여러 장을 받는다. 리스트에서는 삭제가 확인된 저장분만 뺀다.
      if (fromList && !overlay && typeof gid === "string" && !isShownVariant(gid, genData)) continue;
      const asset = typeof gid === "string" ? ownEntry(genData, gid)?.assets?.[0] : undefined;
      const raw = asset?.asset_content_id ? asset.file_path : asset?.source_url || asset?.file_path;
      const url = output.url || (raw ? refMediaSrc({ file_path: raw, type: output.kind }) : undefined);
      if (!url && strict && !bound) throw new Error("연결된 Comfy 미디어를 아직 얻지 못했습니다");
      if (url || bound) out.push({ ...(asset ? assetIdentity(asset) : {}), type: output.kind, url: url || "",
        name: mediaFileName(url || "", output.kind, out.length + 1), label: fileLabel(asset?.file_path, url),
        source_gen_id: typeof gid === "string" ? gid : undefined });
    }
  };
  for (const { s, e } of srcs) {
    if (e.role === "set" || s.kind === "set") continue;
    const port = ports.find(item => item.key === e.comfyInput);
    if (bound && (port?.type === "text" || (v2 && e.comfyInput && cfg?.inputRoles?.[e.comfyInput] === "prompt"))) continue;
    const before = out.length;
    if (s.kind === "reference") (s.refs || []).forEach(pushRef);
    else if (s.kind === "generation" || s.kind === "kt") pushGen(s);
    else if (s.kind === "comfy")
      // 상류 comfy 의 이미지/영상 출력물을 입력으로(comfy→comfy 체인). overlay 가 있으면 이 짝(복사본)의 결과를 읽는다.
      pushComfy(s);
    else if (s.kind === "list") {
      const li = collectListInputs(s.id, cardsById, resolved, overlay);
      // 실행 중이거나 아직 저장하지 않은 출력은 저장된 대표가 사라져도 그대로 읽는다.
      const useComfyOutput = (card: SceneCard) => !!overlay || !!card.comfyCfg?.outputs?.some(
        output => (output.kind === "image" || output.kind === "video") && !output.saved_generation_id);
      const pushGenItem = (gc: SceneCard) => {
        if (gc.kind === "comfy") {
          const before = out.length;
          pushComfy(gc, true);
          if (bound && !e.comfyInput && out.length === before && (useComfyOutput(gc) || !gc.genId))
            fail("리스트에 연결된 Comfy 미디어를 아직 얻지 못했습니다", "missing-list-comfy", undefined, gc.id);
          if (out.length > before || overlay) return;
        }
        pushGen(gc);
      };
      for (const item of listGenItems(li, cardsById, genData, undefined, useComfyOutput)) {
        if (item.kind === "reference") {
          if (bound && !e.comfyInput && !item.refs?.length) fail("리스트에 연결된 미디어를 아직 얻지 못했습니다", "missing-list-media", undefined, item.id);
          (item.refs || []).forEach(pushRef);
        } else pushGenItem(item);
      }
    }
    if (bound) {
      const items = out.splice(before);
      if (!e.comfyInput) {
        if (v2 && !slots.length) fail("Multimodal로 표시한 활성 미디어 칸이 없습니다 — 안쪽에서 역할을 정하세요", "no-media-slots", undefined, s.id);
        if (resolveEdgeRole(e, cardsById, {}, resolved) === "text" && !items.length)
          fail("글 입력에는 목적 칸이 필요합니다 — 글 입력점에 연결하세요", "text-needs-target", undefined, s.id);
        if (!items.length || items.some(item => !item.url)) fail("연결된 미디어를 아직 얻지 못했습니다", "missing-media", undefined, s.id);
        automatic.push(...items);
        continue;
      }
      if (v2) { fail("v2 미디어는 Multimodal 점에 다시 연결하세요", "legacy-media-target", e.comfyInput, s.id); continue; }
      const item = e.comfySourceIndex === undefined ? items.length === 1 ? items[0] : undefined : items[e.comfySourceIndex];
      const row = rows.find(row => row.key === e.comfyInput);
      if (row) {
        if (row.mode !== "파일 그대로") { fail(`입력 칸 ${row.label}에 선이 둘 이상 연결돼 있습니다`, "duplicate-target", row.key, s.id); continue; }
        row.mode = "고정";
      }
      if (!port || !item?.url || item.type !== port.type) {
        fail(`입력을 확인할 수 없습니다: ${e.comfyInput} — 미디어 하나를 연결하세요`, "invalid-media", e.comfyInput, s.id);
        continue;
      }
      if (!row) { fail(`입력 칸 ${port.label}을 찾을 수 없습니다`, "missing-target", port.key, s.id); continue; }
      row.item = item;
      const [node_id, field] = port.key.split("|");
      out.push({ ...item, target: { node_id, field }, ...(e.comfySourceIndex !== undefined ? { comfySourceIndex: e.comfySourceIndex } : {}) });
    }
  }
  const assigned = new Map<string, number>();
  let selectionNeeded = false;
  for (const item of automatic) {
    counts[item.type]++;
    let row = rows.find(row => !row.group && row.type === item.type && row.mode === "파일 그대로" && !fixedKeys.has(row.key));
    if (!row && v2) {
      const groups = slots.filter(slot => slot.group && slot.type === item.type && slot.capacity > (assigned.get(slot.key) ?? 0));
      if (groups.length !== 1) {
        selectionNeeded ||= groups.length > 1;
        extras.push({ ...item, reason: groups.length > 1 ? "묶음 선택 필요" : "수량 초과" });
        continue;
      }
      const slot = groups[0], offset = assigned.get(slot.key) ?? 0;
      row = rows.find(row => row.roleKey === slot.key && row.mode === "파일 그대로");
      if (!row) {
        row = { ...slot, key: `${slot.key.split("|")[0]}|${slot.fields![offset]}`, roleKey: slot.key, mode: "파일 그대로", item: undefined };
        rows.push(row);
      }
      assigned.set(slot.key, offset + 1);
    }
    if (!row) { extras.push({ ...item, reason: "수량 초과" }); continue; }
    row.mode = "자동";
    row.item = item;
    const [node_id, field] = row.roleKey.split("|");
    out.push({ ...item, target: row.group ? cfg?.inputGroupPlan?.[row.roleKey] || row.cutFields?.includes(row.key.split("|")[1])
      ? { node_id, field: row.key.split("|")[1] } : { node_id, group: field } : { node_id, field } });
  }
  const capacity = (type: string) => {
    const groups = slots.filter(slot => slot.type === type && slot.group && slot.capacity > 0);
    return slots.filter(slot => slot.type === type && !slot.group).length + (groups.length === 1 ? groups[0].capacity : 0);
  };
  const limits = { image: capacity("image"), video: capacity("video"), audio: capacity("audio") };
  const over = bound ? overLimitItems(counts, limits) : null;
  const overflowReason = selectionNeeded ? "묶음 선택 필요 — 같은 종류의 Multimodal 묶음을 하나만 표시하세요"
    : over?.map(item => `${item.label} ${item.count}/${item.max}`).join(" · ");
  if (strict && (error || overflowReason)) throw new Error(error || overflowReason);
  return { media: out, rows, extras, counts, over, error, overflowReason, selectionNeeded, issues };
}

export function gatherComfyMedia(comfyId: string, cards: SceneCard[], edges: SceneEdge[], genData: Record<string, Generation>, overlay?: ComfyOutputsById, strict = false): ComfyMediaInput[] {
  return comfyMediaAssignment(comfyId, cards, edges, genData, overlay, strict).media;
}

// 연결된 텍스트로 노출된 text 파라미터를 구동 — 텍스트가 연결돼 있으면(빈 값이어도) 모든 text 타입 파라미터를
//  연결 텍스트로 덮는다(연결이 위젯을 대체). 연결 없으면 원래 편집값 유지. 실행 시 라이브로 읽는다.
export function driveTextParams(
  cardId: string,
  baseParams: Record<string, string | number | boolean>,
  params: { key: string; type: string }[] | undefined,
  cards: SceneCard[],
  edges: SceneEdge[],
  refParents: Record<string, string[]>,
  overlay?: ComfyOutputsById,
  metadata?: ComfyMetadata,
): Record<string, string | number | boolean> {
  const map = new Map(cards.map((c) => [c.id, c] as const));
  const cfg = map.get(cardId)?.comfyCfg;
  if (comfyBound(cfg)) {
    const mediaKeys = new Set(comfyMediaSlots(cfg).map(port => port.key));
    const file = comfyRoleBindings(cfg) ? comfyFileValues(parseComfyWorkflow(cfg.content || "")) : {};
    const out = Object.fromEntries(Object.entries(baseParams).filter(([key]) => !mediaKeys.has(key)));
    const ports = comfyInputPorts(cfg, metadata).filter(item => item.type === "text" && item.enabled !== false);
    for (const port of ports) for (const key of comfyPhysicalInputKeys(cfg!, port.key)) if (out[key] === undefined && file[key] !== undefined) out[key] = file[key];
    const resolved = resolvePortEdges(map, edges, true, content => content === cfg?.content ? metadata ?? comfyMetadataFor(content) : comfyMetadataFor(content));
    for (const port of ports) {
      const link = resolved.find(edge => edge.to === cardId && edge.comfyInput === port.key);
      if (link) for (const key of comfyPhysicalInputKeys(cfg!, port.key)) out[key] = boundTextOf(link.from, map, resolved, overlay) ?? "";
    }
    return out;
  }
  if (!hasTextConnection(cardId, map, edges, refParents)) return baseParams;
  // 연결 텍스트는 '텍스트 입력 노드'의 필드에만 주입(model·resolution 등 설정값 제외). 표시/프롬프트와 동일 판정.
  const keys = comfyTextDriveKeys(params, map.get(cardId)?.comfyCfg?.content);
  if (!keys.size) return baseParams;
  const linked = incomingTextOf(cardId, map, edges, new Set(), overlay); // 빈 문자열 가능
  const out = { ...baseParams };
  for (const k of keys) out[k] = linked;
  return out;
}

// 실제 Comfy API에 영향을 주는 그래프 입력만 정규화한다. 카드 좌표 자체는 제외하되 좌표 변화로
// 미디어 입력 순서가 달라지면 gatherComfyMedia 결과 순서가 바뀌므로 변경으로 판정된다.
function assertPublicComfyInputs(cfg: SceneComfyCfg | undefined, values: Record<string, string | number | boolean>, rows: readonly { key: string; item?: { url: string } }[] = []) {
  if (!cfg?.comfyPublic?.rerun_blocked) return;
  const graph = parseComfyWorkflow(cfg.content || '');
  const needed = cfg.comfyPublic.redacted_slots.filter(slot => slot.kind === 'input');
  const missing = needed.filter(slot => {
    const key = `${slot.node_id}|${slot.field}`;
    if (rows.some(row => row.key === key && row.item?.url)) return false;
    const input = graph.nodes.find(node => node.id === slot.node_id)?.inputs.find(input => input.field === slot.field);
    if (input?.link) return false;
    const value = ownEntry(values, key) ?? input?.value;
    return typeof value !== 'string' || !value.trim();
  });
  if (!needed.length || missing.length) throw new Error(`${COMFY_PUBLIC_INPUT_MESSAGE} — ${missing.map(slot => `${slot.node_id}|${slot.field}`).join(', ') || '입력을 새로 넣으세요'}`);
}

export function collectSceneComfyValues(
  cardId: string, baseParams: Record<string, string | number | boolean>, cards: SceneCard[], edges: SceneEdge[],
  refParents: Record<string, string[]>, overlay?: ComfyOutputsById,
) {
  const card = cards.find(item => item.id === cardId), cfg = card?.comfyCfg;
  if (cfg) { const error = comfyInputNodesError(cfg) || comfyGroupPlanError(cfg); if (error) throw new Error(error); }
  if (cfg) comfyRunContent(cfg);
  if (cfg?.cutLinks !== undefined) {
    const status = comfyCutStatus(cfg);
    if (status.error) throw new Error(status.error);
    if (comfyCutKeys(cfg.cutLinks).length && !comfyRoleBindings(cfg))
      throw new Error("끊긴 선은 Comfy 입력 버전 2가 필요합니다 — API 파일을 다시 넣으세요");
  }
  const unapplied = comfyUnappliedValueKeys(cfg?.content || "", { ...cfg?.paramValues, ...baseParams }, undefined, cfg?.cutLinks);
  if (unapplied.length) throw new Error(`적용할 수 없는 저장 값: ${unapplied.join(", ")} — 안쪽 보기에서 지워 주세요`);
  if (comfyBound(cfg)) {
    if (cfg?.inputBindingVersion !== 1 && !comfyRoleBindings(cfg)) throw new Error("지원하지 않는 Comfy 입력 버전입니다 — 실행하지 않았습니다");
    if (cfg.inputBindingVersion === 1 && cfg.inputRoles !== undefined) throw new Error("v1 카드에 v2 역할이 섞여 있습니다 — 입력 버전을 확인하세요");
    const map = new Map(cards.map(item => [item.id, item]));
    const ports = comfyInputPorts(cfg);
    if (comfyRoleBindings(cfg)) {
      const slots = new Set(comfyMultimodalSlots(cfg).map(slot => slot.key));
      const prompts = comfyTextKeys(cfg);
      if (Object.entries(cleanComfyInputRoles(cfg.inputRoles)).some(([key, role]) => role === "prompt" ? !prompts.has(key) : !slots.has(key)))
        throw new Error("저장된 역할의 목적이 현재 워크플로에 없거나 아직 지원하지 않습니다 — 안쪽에서 역할을 확인하세요");
    }
    const seen = new Set<string>();
    const resolvedEdges = resolvePortEdges(map, edges);
    for (const edge of edges.filter(item => item.to === cardId)) {
      if (edge.role === "set" && map.get(edge.from)?.kind === "set") continue;
      const port = ports.find(item => item.key === (edge.comfyInput ?? ""));
      if ((edge.comfyInput !== undefined && !isComfyInputKey(edge.comfyInput)) || (edge.comfySourceIndex !== undefined && !isComfySourceIndex(edge.comfySourceIndex)))
        throw new Error("입력 선의 목적이나 항목 번호가 잘못되었습니다 — 다시 연결하세요");
      if (comfyRoleBindings(cfg) && edge.comfySourceIndex !== undefined) throw new Error("v2 입력은 Multimodal 점에 다시 연결하세요 — 고정 항목 번호를 그대로 실행하지 않습니다");
      if (!port || port.enabled === false) throw new Error(port?.reason || "이어진 입력의 목적 칸이 없습니다 — 입력점을 다시 연결하세요");
      if ((port.type !== "auto" || comfyNodeBindings(cfg)) && seen.has(port.type === "auto" ? `${port.key}|${resolveInputSourceId(edge.from, map, edges)}` : port.key)) throw new Error(`입력 칸 ${port.label}에 선이 둘 이상 연결돼 있습니다`);
      seen.add(port.type === "auto" ? `${port.key}|${resolveInputSourceId(edge.from, map, edges)}` : port.key);
      const sourceId = resolveInputSourceId(edge.from, map, edges);
      const resolved = resolvedEdges.find(item => item.id === edge.id)
        || (port.type === "auto" && sourceId ? resolvedEdges.find(item => sceneEdgeKey(item) === sceneEdgeKey({ ...edge, from: sourceId })) : undefined);
      if (!resolved) throw new Error(`입력을 찾을 수 없습니다: ${port.label}`);
      const source = map.get(resolved.from);
      if (!source) throw new Error(`입력을 찾을 수 없습니다: ${port.label}`);
      if (port.type === "text" && boundTextOf(resolved.from, map, resolvedEdges, overlay) === undefined)
        throw new Error(`연결된 글을 아직 얻지 못했습니다: ${port.label}`);
    }
  }
  const drivenParamValues = driveTextParams(
    cardId,
    baseParams,
    card?.comfyCfg?.params,
    cards,
    edges,
    refParents,
    overlay,
  );
  const textParamKeys = [...comfyTextKeys(card?.comfyCfg)];
  const copiedParamValues = { ...drivenParamValues };
  if (comfyRoleBindings(cfg)) {
    const metadata = comfyMetadataFor(cfg.content);
    const graph = comfyCutGraph(cfg, metadata), inactive = comfyInactiveSources(parseComfyWorkflow(cfg.content || ""), graph);
    for (const node of graph.nodes) {
      if (inactive.has(node.id)) continue;
      const meta = ownEntry(metadata ?? {}, node.classType);
      if (!meta?.input_definitions || meta.incomplete) continue;
      const values = { ...Object.fromEntries(node.inputs.map(input => [input.field, input.value])),
        ...Object.fromEntries(Object.entries(copiedParamValues).filter(([key]) => key.startsWith(node.id + "|")).map(([key, value]) => [key.slice(node.id.length + 1), value])) };
      const resolved = resolveComfyInputs(meta, values);
      if (resolved.error) throw new Error(resolved.error);
      for (const [field, definition] of resolved.active) if (definition.required && definition.widget && ownEntry(values, field) === undefined)
        throw new Error(`값 입력 필요: ${node.id}|${field}`);
    }
  }
  return { drivenParamValues: copiedParamValues, textParamKeys };
}

export class SceneComfySetError extends Error {}

export function prepareSceneComfyInputs(
  cardId: string,
  baseParams: Record<string, string | number | boolean>,
  cards: SceneCard[],
  edges: SceneEdge[],
  genData: Record<string, Generation>,
  refParents: Record<string, string[]>,
  overlay?: ComfyOutputsById,
  cardRuns?: ComfyCardRuns,
): PreparedSceneComfyInputs {
  const map = new Map(cards.map(card => [card.id, card]));
  const setAssignment = collectSceneGenerationAssignment(cardId, map, resolvePortEdges(map, edges));
  if (setAssignment?.error) throw new SceneComfySetError(setAssignment.error);
  if (setAssignment?.assetDestinations?.length) throw new SceneComfySetError("Comfy는 아직 어셋 SET 저장을 지원하지 않습니다. 어셋 SET 연결을 해제하세요.");
  const card = cards.find((candidate) => candidate.id === cardId);
  const cfg = card?.comfyCfg;
  assertComfyPublicWorkflow(cfg);
  if (cfg) { const error = comfyInputNodesError(cfg) || comfyGroupPlanError(cfg); if (error) throw new Error(error); }
  if (cfg?.comfyPublic?.rerun_blocked && !edges.some(edge => edge.to === cardId)) {
    const graph = parseComfyWorkflow(cfg.content || '');
    const needed = cfg.comfyPublic.redacted_slots.filter(slot => slot.kind === 'input');
    // 분기·배선 해석이 필요한 입력은 기존 메타 재조회 뒤 검사에 맡긴다.
    if (needed.length && needed.every(slot => !slot.field.includes('.') && graph.nodes.some(node => node.id === slot.node_id
      && !node.inputs.some(input => input.link || input.field.includes('.')))))
      assertPublicComfyInputs(cfg, driveTextParams(cardId, baseParams, cfg.params, cards, edges, refParents, overlay));
  }
  const { drivenParamValues: copiedParamValues, textParamKeys } = collectSceneComfyValues(cardId, baseParams, cards, edges, refParents, overlay);
  const effectiveCards = comfyRoleBindings(cfg) ? cards.map(item => item.id === cardId ? { ...item, comfyCfg: { ...cfg, paramValues: copiedParamValues } } : item) : cards;
  const assignment = comfyMediaAssignment(cardId, effectiveCards, edges, genData, overlay, comfyBound(card?.comfyCfg));
  assertPublicComfyInputs(cfg, copiedParamValues, assignment.rows);
  if (comfyRoleBindings(cfg)) {
    const graph = comfyCutGraph(cfg), inactive = comfyInactiveSources(parseComfyWorkflow(cfg.content || ""), graph);
    const filled = new Set(assignment.rows.filter(row => row.item).map(row => row.key));
    for (const [key, plan] of Object.entries(cfg.inputGroupPlan ?? {})) for (const field of plan.required) {
      const id = key.split("|")[0], physical = `${id}|${field}`;
      const occupied = graph.nodes.find(node => node.id === id)?.inputs.some(input => input.field === field && !input.missing);
      if (!occupied && !filled.has(physical)) throw new Error(`값 입력 필요: ${physical} — Ref를 연결하세요`);
    }
    for (const node of graph.nodes) if (!inactive.has(node.id)) for (const input of node.inputs) {
      const key = `${node.id}|${input.field}`, definition = input.definition;
      if (input.link || !input.missing || !definition?.required
        || (definition.autogrow && (!comfyCutKeys(cfg.cutLinks).includes(key) || !definition.autogrow.template_required))) continue;
      if (definition.autogrow || ["IMAGE", "VIDEO", "AUDIO"].includes(definition.type)) {
        if (!filled.has(key)) throw new Error(`값 입력 필요: ${key} — Ref를 연결하세요`);
      } else if (copiedParamValues[key] === undefined && input.value === undefined) throw new Error(`값 입력 필요: ${key}`);
    }
  }
  const destination = comfySetDestination(cardId, cards, edges);
  return {
    media: assignment.media,
    ...(destination ? { destination } : {}),
    drivenParamValues: copiedParamValues,
    textParamKeys,
    inputFingerprint: inputGraphFingerprint(
      cardId,
      cards,
      edges,
      cardRuns ? baseParams : copiedParamValues,
      textParamKeys,
      cardRuns,
    ),
  };
}

/** 저장된 편집 설정/입력만으로 다시 계산한다. 자기 실행 상태와 출력 URL은 지문에 넣지 않는다. */
export function comfySceneFingerprints(scene: Scene, cardId: string): { configFp: string; inputFp: string } | null {
  const card = scene.cards.find(item => item.id === cardId && item.kind === "comfy");
  if (!card?.comfyCfg) return null;
  const cfg = card.comfyCfg;
  const config = { ...(comfyNodeBindings(cfg) ? comfyInputNodeIdentity(cfg) : {}), name: cfg.name, content: cfg.content, nodeCount: cfg.nodeCount,
    ...(cfg.inputGroupPlan !== undefined ? { inputGroupPlan: cfg.inputGroupPlan } : {}),
    ...(cfg.cutLinks !== undefined ? { cutLinks: cleanComfyCutLinks(cfg.cutLinks, cfg.content) } : {}),
    paramExposed: cfg.paramExposed, paramValues: stableParamValues(cfg.paramValues || {}), params: cfg.params,
    ...(comfyBound(cfg) ? { inputBindingVersion: cfg.inputBindingVersion,
      ...(comfyRoleBindings(cfg) ? { inputRoles: Object.entries(cleanComfyInputRoles(cfg.inputRoles)).sort(([a], [b]) => a.localeCompare(b)) } : {}) } : {}) };
  // URL 해소/파일 수집은 여기서 하지 않는다. 저장소 연산과 복구 판정은 문서만 읽는 순수 계산이다.
  // 연결 텍스트는 그래프의 편집 값으로, 상류 Comfy 출력은 묶음 소유로 식별한다.
  // 같은 상류 묶음의 copy/대표 출력이 바뀌어도 후속 실행을 스스로 무효화하지 않는다.
  const values = cfg.paramValues || {};
  // 복구 지문은 임시 메타의 성공/실패와 무관해야 한다. 활성 여부는 실행 준비에서 검사한다.
  const promptKeys = comfyRoleBindings(cfg) ? Object.entries(cleanComfyInputRoles(cfg.inputRoles)).filter(([, role]) => role === "prompt").map(([key]) => key) : [...comfyTextKeys(cfg)];
  const input = inputGraphFingerprint(cardId, scene.cards, scene.edges, values,
    promptKeys, scene.comfyCardRuns || {});
  const hash = (value: string) => sha256Js(new TextEncoder().encode(value));
  return { configFp: hash(JSON.stringify(config)), inputFp: hash(input) };
}
