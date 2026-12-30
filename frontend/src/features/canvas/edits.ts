import { comfyRoleBindings } from "../../lib/comfyWorkflow";
import { PAGE_SIZE } from "../../lib/scenePages";
import {
  sceneRefFingerprint, uid, variantIds, withoutVariants,
  type SceneCard, type SceneCardKind, type SceneEdge, type SceneEdgeRole, type SceneGroup,
  type SceneKtCfg, type SceneModelCfg, type SceneRef, type SceneSetCfg, type SceneSetFolder, type SceneViewTiming,
} from "../../lib/scenes";
import { cleanTiming } from "../../lib/viewTiming";
import { canConnect, collectListInputs, resolveInputSourceId, resolvePortEdges, withCollectorOrder, sceneEdgeKey, selectComfyInput, comfyBound, comfyMinCardHeight } from "../../lib/sceneEdges";
import { CARD_H, pruneGroups } from "../../lib/sceneDerive";
import { buildSelectedConnections } from "../../lib/sceneInteractions";
import type { Generation } from "../../types";
import { reconcileCanvasReferences, withCanvasReferences } from "./references";
import { isComfySourceIndex } from "../../lib/comfyWorkflow";
import { normalizeStrokeCard, restyleStroke } from "../../lib/sceneStroke";
import { isLockedNote, type HeadStyle } from "../../lib/sceneHead";
import { cleanMemoStyle, normalizeMemoCard, type MemoStyle } from "../../lib/sceneMemo";

import { editTable, normalizeTableCard, sizedTable, type TableAction } from "../../lib/sceneTable";

export interface CanvasSnapshot { cards: SceneCard[]; edges: SceneEdge[]; groups: SceneGroup[] }
export type CanvasEditCommand =
  | { type: "createPage"; id: string; pageId: string; position: { x: number; y: number } }
  | { type: "createStroke"; card: SceneCard }
  | { type: "styleStroke"; cardId: string; style: { color?: string; width?: 2 | 6; locked?: boolean } }
  // rows·cols = 표 도구로 끌어 정한 칸 수(없으면 기본 3×3)
  | { type: "createTable"; id: string; position: { x: number; y: number }; rows?: number; cols?: number }
  | { type: "editTable"; cardId: string; action: TableAction }
  | { type: "editCardPrompt"; cardId: string; prompt: string }
  | { type: "editNodeText"; cardId: string; text: string }
  | { type: "editSetTags"; cardId: string; tagsText: string }
  | { type: "setSetKtShot"; cardId: string; ktShot?: SceneSetCfg["ktShot"] }
  | { type: "setSetFolder"; cardId: string; folder?: SceneSetFolder }
  | { type: "addKtResults"; cardId: string; ids: string[]; restored?: boolean }
  | { type: "editKtConfig"; cardId: string; patch: SceneKtCfg }
  | { type: "setNodeColor"; cardId: string; color: string }
  | { type: "setNodeFontSize"; cardId: string; fontSize: number }
  | { type: "styleHead"; cardId: string; style: HeadStyle }
  | { type: "styleMemo"; cardId: string; style: MemoStyle }
  | { type: "createMemo"; id: string; position: { x: number; y: number }; bg: string; author?: string }
  | { type: "setCardBatch"; cardId: string; count: number }
  | { type: "saveModelConfig"; cardId: string; config: SceneModelCfg }
  // 모델 설정 저장 직후 화면이 잰 높이로 카드를 늘린다 — 실행 취소는 설정 저장 한 번으로 함께 돌아간다(파생)
  | { type: "fitCardHeight"; cardId: string; h: number }
  | { type: "setCardReferences"; cardId: string; references: SceneRef[] }
  | { type: "synchronizeReferences" }
  // role: 출력을 못 푸는 INPUT 을 생성 카드에 미리 이을 때 놓은 칸(그 선에만 붙인다 — 풀린 INPUT 은 소스 종류로 칸이 정해진다)
  // order: 새 선의 순번을 정해 둔다(다시 잇기가 옛 선의 자리를 이어받을 때만 — 없으면 List·Render 끝 순번)
  | { type: "connectCards"; pairs: Array<[string, string]>; role?: SceneEdgeRole; comfyInput?: string; comfySourceIndex?: number; order?: number }
  | { type: "disconnectEdges"; edgeIds: string[] }
  | { type: "reconnectEdge"; edgeId: string; from: string; to: string; role?: SceneEdgeRole; comfyInput?: string }
  | { type: "connectSelectedCards"; cardIds: string[] }
  // text: 글 카드의 처음 글 — 만들기와 한 명령(되돌리기 한 칸, MV Agent 화면 동작 docs/status/MVAgent_화면동작_2026-11-12.md 3-3b)
  | { type: "createNode"; id: string; kind: SceneCardKind; position: { x: number; y: number }; text?: string }
  | { type: "createConnectedGeneration"; id: string; position: { x: number; y: number }; sourceIds: string[] }
  // 이미 있는 생성물을 결과 그대로(genId·genIds·상태) 카드로 놓는다 — 폴더 창에서 끌어 놓기(Jay 2026-10-22). 붙여넣기(pasteNodes)는
  //  복사해 둔 카드와 연결을 옮기는 길이라 따로 둔다(Codex 설계 검토 — 그때는 붙여넣기가 결과를 지웠다. 2026-11-23 부터 결과도 그대로 온다).
  | { type: "addGenerationCards"; cards: SceneCard[] }
  // Validated D drops only: preserve mixed generation/asset/url order and exact positions.
  | { type: "addDroppedCards"; cards: SceneCard[] }
  | { type: "setInputChannel"; cardId: string; channel: string }
  | { type: "orderListItems"; listId: string; orderedIds: string[] }
  | { type: "toggleRenderItems"; renderId: string; clickedId: string; targetIds: string[] }
  | { type: "toggleListSplit"; listId: string; clickedId: string; targetIds: string[] }
  | { type: "orderListResults"; listId: string; genCardId: string; orderedIds: string[] }
  | { type: "toggleListResult"; listId: string; generationId: string }
  // View 재생 창에서 정한 길이(Time·클립 길이·반복) — undefined 면 칸을 지운다(원래 길이로)
  | { type: "setViewTiming"; cardId: string; timing?: SceneViewTiming }
  | { type: "selectCardVariant"; cardId: string; generationId: string }
  | { type: "removeCardVariants"; cardId: string; removedIds: string[] }
  | { type: "createGroup"; id: string; cardIds: string[]; rect: SceneGroup["rect"] }
  | { type: "removeGroups"; groupIds: string[] }
  | { type: "deleteGroups"; groupIds: string[] }
  | { type: "lockGroups"; groupIds: string[]; locked: boolean }
  | { type: "fitGroups"; groupIds: string[] }
  | { type: "renameGroup"; groupId: string; name: string }
  | { type: "toggleGroupsCollapsed"; groupIds: string[]; anchorId: string }
  | { type: "colorGroups"; groupIds: string[]; color?: string }
  | { type: "removeCards"; cardIds: string[] }
  | { type: "arrangeCards"; positions: Readonly<Record<string, { x: number; y: number }>> };

interface CanvasEdit {
  snapshot: CanvasSnapshot;
  policy: "user" | "deferred" | "derived";
  /** D-only result metadata, including an evaluated drop which accepted nothing. */
  acceptedCards?: SceneCard[];
}

const newCard = (id: string, kind: SceneCardKind, position: { x: number; y: number }): SceneCard => {
  const base = { id, ...position, kind };
  switch (kind) {
    case "text": case "output": return { ...base, text: "" };
    case "set": return { ...base, w: 152, h: 130, setCfg: { tagsText: "" } }; // 모델·리스트 등 기본 노드와 같은 크기(Jay 2026-10-30, 전엔 160×136)
    case "head": return { ...base, text: "제목", color: "#e8c341", fontSize: 32 };
    case "table": return normalizeTableCard(base);
    case "memo": return normalizeMemoCard({ ...base, text: "" });
    // 새 생성·Comfy 카드의 처음 크기 = 180×150(Jay 2026-10-30 안 B). Comfy 는 파라미터를 고르면 넘친 만큼 저절로 늘어난다(SceneBoard requestFit).
    case "comfy": return { ...base, w: 180, h: 150, comfyCfg: { inputBindingVersion: 2, inputRoles: {}, status: "idle", paramExposed: [], paramValues: {}, params: [] } };
    case "kt": return { ...base, w: 180, h: 150, ktCfg: {} };
    case "reference": case "generation": return { ...base, kind: "generation", w: 180, h: 150, status: "empty", refs: [], genId: null };
    default: return base;
  }
};

// 빠진 것 자리에 새로 들어온 것을 끼우고 나머지 순서는 그대로 둔다(빠진 것·새 것이 둘 다 있을 때만) — 연결선 보내는 쪽 바꾸기용.
function swapInPlace<T>(before: readonly T[], after: T[], key: (item: T) => string): T[] {
  const was = new Set(before.map(key)), now = new Set(after.map(key));
  const gone = before.findIndex(item => !now.has(key(item)));
  const added = after.filter(item => !was.has(key(item)));
  if (gone < 0 || !added.length) return after;
  const kept = after.filter(item => was.has(key(item)));
  kept.splice(before.slice(0, gone).filter(item => now.has(key(item))).length, 0, ...added);
  return kept;
}
const refKey = (ref: SceneRef) => `${ref.file_path}#${ref.source_gen_id || ""}`; // reconcileRefs 와 같은 열쇠
// 누른 줄의 반대 상태로 대상 줄 모두를 맞춘다(여러 줄 고름 = 같은 상태로) — 렌더 체크·리스트 펼침 공용. 없는 카드는 뺀다.
function toggleIds(ids: string[] | undefined, command: { clickedId: string; targetIds: string[] }, cards: readonly SceneCard[]): string[] {
  const existing = new Set(cards.map(card => card.id));
  const set = new Set(ids || []);
  const add = !set.has(command.clickedId);
  for (const id of command.targetIds) if (existing.has(id)) add ? set.add(id) : set.delete(id);
  return [...set];
}

// 현재 문서에 명령의 필드만 적용한다. 저장/Undo 정책은 화면에서 선택할 수 없다.
export function applyCanvasEdit(
  current: CanvasSnapshot,
  command: CanvasEditCommand,
  generations: Readonly<Record<string, Generation>>,
): CanvasEdit | null {
  let { cards, edges, groups } = current;
  let policy: CanvasEdit["policy"] = "user";
  let acceptedCards: SceneCard[] | undefined;
  const inLockedTableGroup = (id: string) => cards.some(card => card.id === id && (card.kind === "table" || card.kind === "stroke")) && groups.some(group => group.locked && group.cardIds.includes(id));
  if ("cardId" in command && inLockedTableGroup(command.cardId)) return null;
  const withRefs = (value: SceneCard[], links = edges) => withCanvasReferences(value, links, generations);
  const patchCard = (cardId: string, patch: (card: SceneCard) => SceneCard) => {
    if (!cards.some(card => card.id === cardId)) return false;
    cards = cards.map(card => card.id === cardId ? patch(card) : card);
    return true;
  };
  switch (command.type) {
    case "createPage": {
      if (!command.pageId || cards.some(card => card.id === command.id || card.kind === "page" && card.pageId === command.pageId)) return null;
      cards = [...cards, { id: command.id, kind: "page", pageId: command.pageId, ...command.position, ...PAGE_SIZE }];
      break;
    }
    case "createStroke": {
      if (command.card.kind !== "stroke" || cards.some(card => card.id === command.card.id)) return null;
      let card: SceneCard;
      try { card = normalizeStrokeCard(command.card); } catch { return null; }
      cards = [...cards, card]; break;
    }
    case "styleStroke": {
      const card = cards.find(card => card.id === command.cardId && card.kind === "stroke");
      if (!card) return null;
      const next = restyleStroke(card, command.style);
      if (!next) return null;
      cards = cards.map(item => item.id === next.id ? next : item); break;
    }
    case "createTable": {
      if (cards.some(card => card.id === command.id)) return null;
      const sized = command.rows && command.cols ? { table: sizedTable(command.rows, command.cols) } : {};
      cards = [...cards, normalizeTableCard({ id: command.id, kind: "table", ...command.position, ...sized })];
      break;
    }
    case "editTable": {
      const card = cards.find(card => card.id === command.cardId);
      if (!card) return null;
      const next = editTable(card, command.action);
      if (!next) return null;
      cards = cards.map(item => item.id === card.id ? next : item);
      if (command.action.type === "text") policy = "deferred";
      break;
    }
    case "editCardPrompt":
      if (!patchCard(command.cardId, card => ({ ...card, prompt: command.prompt }))) return null;
      policy = "deferred"; break;
    case "editNodeText": {
      if (cards.some(card => card.id === command.cardId && isLockedNote(card))) return null;
      const before = cards.find(card => card.id === command.cardId);
      if (!patchCard(command.cardId, card => ({ ...card, text: command.text }))) return null;
      // Text 가 채워지거나 비면 New 가 번호를 따를 Text 가 바뀐다(references.ts textOrder)
      if (before?.kind === "text" && !before.text?.trim() !== !command.text.trim()) cards = withRefs(cards);
      policy = "deferred"; break;
    }
    case "editSetTags":
      if (!patchCard(command.cardId, card => ({ ...card, setCfg: { ...(card.setCfg || {}), tagsText: command.tagsText } }))) return null;
      policy = "deferred"; break;
    case "setSetKtShot":
      if (!patchCard(command.cardId, card => ({ ...card, setCfg: { ...card.setCfg, ktShot: command.ktShot } }))) return null;
      break;
    case "setSetFolder":
      if (!patchCard(command.cardId, card => ({ ...card, setCfg: { ...(card.setCfg || {}), folder: command.folder } }))) return null;
      break;
    case "addKtResults": {
      const card = cards.find(item => item.id === command.cardId && item.kind === "kt");
      if (!card) return null;
      const ids = variantIds(card);
      const added = command.ids.filter(id => !ids.includes(id));
      if (!added.length) return null;
      patchCard(card.id, item => ({ ...item, genIds: [...new Set([...ids, ...added])], genId: command.restored && item.genId ? item.genId : added[0] }));
      policy = "derived"; break;
    }
    case "editKtConfig": {
      const card = cards.find(item => item.id === command.cardId && item.kind === "kt");
      const patch = Object.entries(command.patch) as Array<[keyof SceneKtCfg, unknown]>;
      if (!card || !patch.some(([key, value]) => card.ktCfg?.[key] !== value)) return null;
      patchCard(card.id, item => ({ ...item, ktCfg: { ...item.ktCfg, ...command.patch } }));
      break;
    }
    case "setNodeColor":
      if (cards.some(card => card.id === command.cardId && isLockedNote(card))) return null;
      if (cards.some(card => card.id === command.cardId && card.kind === "table")) {
        const next = editTable(cards.find(card => card.id === command.cardId)!, { type: "style", style: { color: command.color } });
        if (!next) return null;
        patchCard(command.cardId, () => next); break;
      }
      if (!patchCard(command.cardId, card => ({ ...card, color: command.color }))) return null;
      break;
    case "setNodeFontSize":
      if (cards.some(card => card.id === command.cardId && isLockedNote(card))) return null;
      if (cards.some(card => card.id === command.cardId && card.kind === "table")) {
        const next = editTable(cards.find(card => card.id === command.cardId)!, { type: "style", style: { fontSize: command.fontSize } });
        if (!next) return null;
        patchCard(command.cardId, () => next); break;
      }
      if (!patchCard(command.cardId, card => ({ ...card, fontSize: Math.max(12, Math.min(200, Math.round(command.fontSize))) }))) return null;
      break;
    case "styleMemo": {
      const card = cards.find(card => card.id === command.cardId && card.kind === "memo");
      if (!card || (isLockedNote(card) && Object.keys(command.style).some(key => key !== "locked"))) return null;
      const style = cleanMemoStyle(command.style);
      if (!style || !Object.keys(style).some(key => style[key as keyof MemoStyle] !== normalizeMemoCard(card)[key as keyof MemoStyle])) return null;
      patchCard(card.id, card => normalizeMemoCard({ ...card, ...style }));
      break;
    }
    case "styleHead": {
      const card = cards.find(card => card.id === command.cardId && card.kind === "head");
      if (!card || (card.locked && Object.keys(command.style).some(key => key !== "locked"))) return null;
      const style = { ...command.style };
      if (style.fontSize !== undefined) {
        if (!Number.isFinite(style.fontSize)) return null;
        style.fontSize = Math.max(12, Math.min(200, Math.round(style.fontSize)));
      }
      if (style.bg !== undefined && !/^#[0-9a-f]{6}$/i.test(style.bg)) return null;
      const defaults: HeadStyle = { fontFamily: "sans", align: "left", bold: true, italic: false, underline: false, strike: false, locked: false, fontSize: 32, color: "#e8c341", bg: undefined };
      if (!(Object.keys(style) as Array<keyof HeadStyle>).some(key => style[key] !== (card[key] ?? defaults[key]))) return null;
      patchCard(card.id, card => {
        const next = { ...card, ...style };
        if ("bg" in style && !style.bg) delete next.bg; // 배경 없음 = 칸을 지운다(빈 값으로 남기지 않음)
        return next;
      });
      break;
    }
    case "setCardBatch":
      if (!patchCard(command.cardId, card => ({ ...card, batchCount: Math.max(1, Math.min(4, command.count)) }))) return null;
      break;
    case "saveModelConfig":
      if (!patchCard(command.cardId, card => ({ ...card, modelCfg: command.config }))) return null;
      break;
    case "fitCardHeight":
      if (!patchCard(command.cardId, card => ({ ...card, h: Math.round(command.h) }))) return null;
      policy = "derived"; break;
    case "setCardReferences": {
      const card = cards.find(item => item.id === command.cardId);
      if (!card || card.kind !== "generation") return null;
      const refs = reconcileCanvasReferences(command.references, card.id, cards, edges, generations);
      if (sceneRefFingerprint(card.refs || []) !== sceneRefFingerprint(refs))
        patchCard(card.id, item => ({ ...item, refs }));
      break;
    }
    case "synchronizeReferences": {
      const next = withRefs(cards);
      if (!cards.some((card, index) => card.kind === "generation" &&
        sceneRefFingerprint(card.refs || []) !== sceneRefFingerprint(next[index].refs || []))) return null;
      cards = next; policy = "derived"; break;
    }
    case "connectCards": {
      if (command.comfySourceIndex !== undefined && !isComfySourceIndex(command.comfySourceIndex)) return null;
      const seen = new Set(edges.map(sceneEdgeKey));
      const additions: SceneEdge[] = [];
      const byId = new Map(cards.map(card => [card.id, card]));
      for (const [from, to] of command.pairs) {
        const source = byId.get(from), target = byId.get(to);
        if (!source || !target || !canConnect(source, target, byId, [...edges, ...additions])) continue;
        const set = target.kind === "comfy" && source.kind === "set";
        if (target.kind === "comfy" && command.comfyInput === "$set" && !set) continue;
        if (set && command.comfyInput !== undefined && command.comfyInput !== "$set") continue;
        const bound = target.kind === "comfy" && !set && comfyBound(target.comfyCfg);
        if (comfyRoleBindings(target.comfyCfg) && command.comfySourceIndex !== undefined) continue;
        const comfyInput = bound ? selectComfyInput(source, target, byId, [...edges, ...additions], command.comfyInput) : undefined;
        if (bound && (comfyInput === undefined || (!comfyInput.startsWith("$ref|") && comfyInput !== "" && [...edges, ...additions].some(edge => edge.to === to && edge.comfyInput === comfyInput)))) continue;
        const binding = set ? { role: "set" as const } : bound ? { ...(comfyInput ? { comfyInput } : { role: "ref" as const }), ...(comfyInput && command.comfySourceIndex !== undefined ? { comfySourceIndex: command.comfySourceIndex } : {}) } : {};
        const key = sceneEdgeKey({ from, to, ...binding });
        if (seen.has(key)) continue;
        const role = command.role && source.kind === "input" && !resolveInputSourceId(from, byId, edges) ? command.role : undefined;
        seen.add(key); additions.push({ id: uid(), from, to, ...binding, ...(role ? { role } : {}), ...(command.order != null ? { order: command.order } : {}) });
      }
      if (!additions.length) return null;
      edges = [...edges, ...withCollectorOrder(edges, additions, byId)];
      for (const edge of additions.filter(edge => edge.role === "set"))
        patchCard(edge.to, card => card.kind === "comfy" ? { ...card, h: Math.max(card.h ?? CARD_H, comfyMinCardHeight(card.comfyCfg)) } : card);
      cards = withRefs(cards); break;
    }
    case "disconnectEdges": {
      const removed = new Set(command.edgeIds);
      const next = edges.filter(edge => !removed.has(edge.id));
      if (next.length === edges.length) return null;
      edges = next; cards = withRefs(cards); break;
    }
    case "reconnectEdge": {
      // 선 끝을 옮긴다 = 옛 선을 빼고 connectCards 규칙으로 새 선을 넣는 한 명령(되돌리기 한 번). 새 선이 안 되면 아무것도 안 바꾼다.
      const old = edges.find(edge => edge.id === command.edgeId);
      if (!old || (old.from === command.from && old.to === command.to && (command.comfyInput ?? old.comfyInput) === old.comfyInput)) return null;
      const rest = edges.filter(edge => edge.id !== old.id);
      const target = cards.find(card => card.id === command.to);
      const comfySourceIndex = old.from === command.from && !comfyRoleBindings(target?.comfyCfg) ? old.comfySourceIndex : undefined;
      // 받는 쪽은 그대로 두고 보내는 쪽만 바꾸면 새 선이 옛 선의 자리를 이어받는다(Jay 2026-12-04) — List 번호가 끝으로 밀리지 않게.
      const sameTarget = old.to === command.to;
      const moved = applyCanvasEdit({ cards, edges: rest, groups },
        { type: "connectCards", pairs: [[command.from, command.to]], role: command.role, comfyInput: command.comfyInput, comfySourceIndex,
          ...(sameTarget && old.order != null ? { order: old.order } : {}) }, generations);
      if (moved && sameTarget) {
        // 순번(order)만으로 못 지키는 두 곳도 새 것이 옛 것 자리로: 손으로 바꾼 List 안 순서(listOrder)·받는 생성 카드의 @image 순서(refs).
        //  손 순서는 받는 List 뿐 아니라 그 List 를 받는 아래 단계 List(L1 → L2)에도 있다 — 손 순서가 있는 List 전부(묶음 리뷰 8 A2)
        const items = (listId: string, links: SceneEdge[]) => {
          const byId = new Map(cards.map(card => [card.id, card]));
          const inputs = collectListInputs(listId, byId, resolvePortEdges(byId, links));
          return inputs.kind === "reference" ? inputs.referenceCardIds : inputs.kind === "set" ? inputs.setCardIds : null;
        };
        const was = new Map(cards.flatMap(card => { const ids = card.listOrder ? items(card.id, edges) : null; return ids ? [[card.id, ids] as const] : []; }));
        const before = new Map(cards.map(card => [card.id, card.refs || []]));
        cards = moved.snapshot.cards; edges = moved.snapshot.edges;
        for (const [listId, ids] of was) {
          const now = items(listId, edges), next = now && swapInPlace(ids, now, id => id);
          if (next && next !== now) patchCard(listId, card => ({ ...card, listOrder: next }));
        }
        cards = cards.map(card => {
          const refs = card.kind === "generation" && card.refs ? swapInPlace(before.get(card.id) || [], card.refs, refKey) : card.refs;
          return refs === card.refs ? card : { ...card, refs };
        });
        break;
      }
      if (moved) return moved;
      // 같은 두 노드 사이 선이 이미 있으면 옮긴 선은 그 선과 합쳐진다(옛 선만 빠짐). Comfy 는 입력점마다 달라 합치지 않는다.
      if (!target || target.kind === "comfy" || !rest.some(edge => edge.from === command.from && edge.to === command.to)) return null;
      edges = rest; cards = withRefs(cards); break;
    }
    case "connectSelectedCards": {
      const additions = buildSelectedConnections(cards, edges, new Set(command.cardIds), uid);
      if (!additions.length) return null;
      edges = [...edges, ...withCollectorOrder(edges, additions, new Map(cards.map(card => [card.id, card])))];
      for (const edge of additions.filter(edge => edge.role === "set"))
        patchCard(edge.to, card => card.kind === "comfy" ? { ...card, h: Math.max(card.h ?? CARD_H, comfyMinCardHeight(card.comfyCfg)) } : card);
      cards = withRefs(cards); break;
    }
    case "createMemo": {
      if (cards.some(card => card.id === command.id)) return null;
      cards = [...cards, normalizeMemoCard({ id: command.id, kind: "memo", ...command.position, bg: command.bg, author: command.author })];
      break;
    }
    case "createNode":
    case "createConnectedGeneration": {
      if (cards.some(card => card.id === command.id) || (command.type === "createNode" && command.kind === "stroke")) return null;
      const base = newCard(command.id, command.type === "createNode" ? command.kind : "generation", command.position);
      const card = command.type === "createNode" && command.text !== undefined && base.kind === "text" ? { ...base, text: command.text } : base;
      if (command.type === "createConnectedGeneration") {
        const byId = new Map(cards.map(item => [item.id, item]));
        const sources = new Set(command.sourceIds);
        const additions = cards.filter(item => sources.has(item.id) && canConnect(item, card, byId, edges))
          .map(item => ({ id: uid(), from: item.id, to: card.id }));
        edges = [...edges, ...additions];
      }
      cards = withRefs([...cards, card]); break;
    }
    case "addGenerationCards": {
      const fresh = command.cards.filter(card => card.kind === "generation" && !!card.genId && !cards.some(item => item.id === card.id));
      if (!fresh.length) return null;
      cards = withRefs([...cards, ...fresh]); break;
    }
    case "addDroppedCards": {
      if (command.cards.length > 100) return { snapshot:current, policy, acceptedCards:[] }; // D envelope limit; not a general append API.
      const seen = new Set(cards.map(card => card.id));
      const fresh = command.cards.filter(card => {
        if (!card || typeof card.id !== "string" || !card.id || seen.has(card.id)
          || !Number.isFinite(card.x) || !Number.isFinite(card.y)) return false;
        if (card.kind === "generation") {
          if (Object.keys(card).some(key => !["id","kind","x","y","genId","genIds","selected_output","prompt","status"].includes(key))
            || typeof card.genId !== "string" || !card.genId.trim() || card.genId.length > 256 || /[\x00-\x1f\x7f]/.test(card.genId)
            || !Array.isArray(card.genIds) || card.genIds.length !== 1 || card.genIds[0] !== card.genId
            || card.selected_output && (card.selected_output.generation_id !== card.genId
              || typeof card.selected_output.file_path !== "string" || !card.selected_output.file_path)) return false;
        } else if (card.kind === "reference") {
          if (Object.keys(card).some(key => !["id","kind","x","y","refs"].includes(key))
            || !Array.isArray(card.refs) || card.refs.length !== 1) return false;
          const ref = card.refs[0];
          if (!ref || ref.origin !== "asset" || !["image","video","audio"].includes(ref.type)
            || typeof ref.name !== "string" || !ref.name || ref.name.length > 1024 || /[\x00-\x1f\x7f]/.test(ref.name) || typeof ref.file_path !== "string"
            || /[\x00-\x1f\x7f]/.test(ref.file_path) || ref.source_gen_id || ref.from_card) return false;
          const token = /^asset:([^|]+)\|(.+)$/.exec(ref.file_path);
          if (token) {
            if (/[:]|^[\\/]|(?:^|[\\/])\.\.(?:[\\/]|$)/.test(token[2])) return false;
          } else {
            try { if (!["http:","https:"].includes(new URL(ref.file_path).protocol)) return false; }
            catch { return false; }
          }
        } else return false;
        seen.add(card.id);
        return true;
      });
      if (!fresh.length) return { snapshot:current, policy, acceptedCards:[] };
      cards = withRefs([...cards, ...fresh]);
      acceptedCards = cards.slice(cards.length-fresh.length);
      break;
    }
    case "setInputChannel":
      if (!patchCard(command.cardId, card => ({ ...card, channel: command.channel || undefined }))) return null;
      cards = withRefs(cards); break;
    case "orderListItems": {
      const byId = new Map(cards.map(card => [card.id, card]));
      const kind = collectListInputs(command.listId, byId, resolvePortEdges(byId, edges)).kind;
      const referenceList = kind === "reference";
      if (referenceList || kind === "set") patchCard(command.listId, card => ({ ...card, listOrder: command.orderedIds }));
      else edges = edges.map(edge => {
        const index = command.orderedIds.indexOf(edge.from);
        return edge.to === command.listId && index >= 0 ? { ...edge, order: index } : edge;
      });
      cards = withCanvasReferences(cards, edges, generations, command.listId);
      break;
    }
    case "toggleRenderItems": {
      if (!patchCard(command.renderId, card => ({ ...card, unchecked: toggleIds(card.unchecked, command, cards) }))) return null;
      break;
    }
    case "toggleListSplit": {
      // 리스트 줄의 ▶ 묶음 / ▼ 개별 — 넘기는 결과가 바뀌니 받는 생성 카드의 레퍼런스도 다시 맞춘다
      if (!patchCard(command.listId, card => ({ ...card, listSplit: toggleIds(card.listSplit, command, cards) }))) return null;
      cards = withRefs(cards); break;
    }
    case "orderListResults": {
      // ▼ 개별 결과 줄의 손 순서 — 이 카드 결과의 옛 차례를 빼고 새 차례를 붙인다(다른 카드 결과의 차례는 그대로)
      const generation = cards.find(card => card.id === command.genCardId);
      const mine = new Set(generation ? variantIds(generation) : []);
      const ordered = command.orderedIds.filter(id => mine.has(id));
      if (!ordered.length || !patchCard(command.listId, card =>
        ({ ...card, listResultOrder: [...(card.listResultOrder || []).filter(id => !mine.has(id)), ...ordered] }))) return null;
      cards = withCanvasReferences(cards, edges, generations, command.listId); break;
    }
    case "toggleListResult": {
      // 결과 줄의 눈 — 끄면 다음 노드에 안 넘긴다
      if (!patchCard(command.listId, card => {
        const hidden = new Set(card.listHidden || []);
        if (!hidden.delete(command.generationId)) hidden.add(command.generationId);
        return { ...card, listHidden: [...hidden] };
      })) return null;
      cards = withRefs(cards); break;
    }
    case "setViewTiming": {
      const timing = cleanTiming(command.timing);
      if (!patchCard(command.cardId, ({ viewTiming: _old, ...card }) => (timing ? { ...card, viewTiming: timing } : card))) return null;
      break;
    }
    case "selectCardVariant":
      if (!patchCard(command.cardId, card => ({ ...card, genId: command.generationId }))) return null;
      policy = "derived"; break;
    case "removeCardVariants": {
      const removed = new Set(command.removedIds);
      if (!removed.size || !patchCard(command.cardId, card => {
        const next = withoutVariants(card, removed);
        return { ...next, status: next.genIds?.length ? card.status : "empty" };
      })) return null;
      policy = "derived"; break;
    }
    case "createGroup": {
      const existing = new Set(cards.map(card => card.id));
      const ids = [...new Set(command.cardIds)].filter(id => existing.has(id));
      if (!ids.length || groups.some(group => group.id === command.id)) return null;
      groups = pruneGroups(groups, new Set(ids), existing);
      groups = [...groups, { id: command.id, name: `Group ${groups.length + 1}`, cardIds: ids, rect: command.rect }]; // 새 그룹 이름은 영어(Jay 12-11)
      break;
    }
    case "lockGroups": {
      const ids = new Set(command.groupIds);
      if (!groups.some(group => ids.has(group.id) && !!group.locked !== command.locked)) return null;
      groups = groups.map(group => ids.has(group.id) ? { ...group, locked: command.locked } : group);
      break;
    }
    case "fitGroups": {
      const ids = new Set(command.groupIds), liveIds = new Set(cards.map(card => card.id));
      const targets = new Set(groups.filter(group => ids.has(group.id) && !group.locked && group.rect && group.cardIds.some(id => liveIds.has(id))).map(group => group.id));
      if (!targets.size) return null;
      groups = groups.map(group => {
        if (!targets.has(group.id)) return group;
        const { rect: _rect, ...auto } = group;
        return auto;
      });
      break;
    }
    case "deleteGroups": {
      const ids = new Set(command.groupIds);
      const protectedIds = new Set(groups.filter(group => group.locked && !ids.has(group.id)).flatMap(group => group.cardIds));
      const cardIds = groups.filter(group => ids.has(group.id)).flatMap(group => group.cardIds).filter(id => !protectedIds.has(id));
      const removed = applyCanvasEdit(current, { type: "removeCards", cardIds }, generations);
      if (removed) ({ cards, edges, groups } = removed.snapshot);
      groups = groups.filter(group => !ids.has(group.id));
      break;
    }
    case "removeGroups": {
      const ids = new Set(command.groupIds); groups = groups.filter(group => !ids.has(group.id)); break;
    }
    case "renameGroup":
      groups = groups.map(group => group.id === command.groupId ? { ...group, name: command.name } : group); break;
    case "toggleGroupsCollapsed": {
      const collapsed = !groups.find(group => group.id === command.anchorId)?.collapsed;
      const ids = new Set(command.groupIds);
      groups = groups.map(group => ids.has(group.id) ? { ...group, collapsed } : group); break;
    }
    case "colorGroups": {
      const ids = new Set(command.groupIds);
      groups = groups.map(group => ids.has(group.id) ? { ...group, color: command.color || undefined } : group); break;
    }
    case "removeCards": {
      if (!command.cardIds.length) return null;
      const ids = new Set(command.cardIds.filter(id => !inLockedTableGroup(id) && !cards.some(card => card.id === id && isLockedNote(card))));
      if (!ids.size) return null;
      edges = edges.filter(edge => !ids.has(edge.from) && !ids.has(edge.to));
      cards = withRefs(cards.filter(card => !ids.has(card.id)).map(card =>
        card.kind === "input" && card.channel && ids.has(card.channel) ? { ...card, channel: undefined } : card));
      groups = pruneGroups(groups, ids, new Set(cards.map(card => card.id))); break;
    }
    case "arrangeCards":
      cards = withRefs(cards.map(card => !inLockedTableGroup(card.id) && !isLockedNote(card) && command.positions[card.id] ? { ...card, ...command.positions[card.id] } : card)); break;
  }
  const snapshot = { cards, edges, groups };
  return acceptedCards === undefined ? { snapshot, policy } : { snapshot, policy, acceptedCards };
}
