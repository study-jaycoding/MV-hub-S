import { t } from "./i18n";
import { comfyRoleBindings } from "./comfyWorkflow";
import { settleComfyRunning, withoutVariants, type SceneCard, type SceneEdge, type SceneRef } from "./scenes";
import { canConnect, sceneEdgeKey, selectComfyInput, comfyBound, comfyMinCardHeight } from "./sceneEdges";
import { isComfySourceIndex } from "./comfyWorkflow";

export const SCENE_GRID = 22;

export const snapSceneGrid = (value: number, grid = SCENE_GRID) =>
  Math.round(value / grid) * grid;

interface ResizeSceneCardOptions {
  cards: SceneCard[];
  cardId: string;
  startSize: { w: number; h: number };
  clientDelta: { x: number; y: number };
  zoom: number;
  minSize: { w: number; h: number };
  grid?: number;
}

export function resizeSceneCard({
  cards,
  cardId,
  startSize,
  clientDelta,
  zoom,
  minSize,
  grid = SCENE_GRID,
}: ResizeSceneCardOptions): {
  cards: SceneCard[];
  size: { w: number; h: number };
  changed: boolean;
} {
  const safeZoom = Number.isFinite(zoom) && zoom > 0 ? zoom : 1;
  const size = {
    w: Math.max(minSize.w, snapSceneGrid(startSize.w + clientDelta.x / safeZoom, grid)),
    h: Math.max(minSize.h, snapSceneGrid(startSize.h + clientDelta.y / safeZoom, grid)),
  };
  const current = cards.find((card) => card.id === cardId);
  if (!current) return { cards, size, changed: false };

  const currentWidth = current.w ?? startSize.w;
  const currentHeight = current.h ?? startSize.h;
  if (current.kind === "comfy") size.h = Math.max(size.h, comfyMinCardHeight(current.comfyCfg));
  if (currentWidth === size.w && currentHeight === size.h) {
    return { cards, size, changed: false };
  }

  return {
    cards: cards.map((card) =>
      card.id === cardId ? { ...card, w: size.w, h: size.h } : card,
    ),
    size,
    changed: true,
  };
}

export interface SceneClipboard {
  cards: SceneCard[];
  edges: SceneEdge[];
  inEdges: SceneEdge[];
}

export type ScenePasteIntent = "image" | "nodes" | "none";

export function scenePasteIntent(
  imageKey: string | null,
  lastImageKey: string | null,
  nodeCount: number,
): ScenePasteIntent {
  const hasNodes = nodeCount > 0;
  if (imageKey && (imageKey !== lastImageKey || !hasNodes)) return "image";
  if (hasNodes) return "nodes";
  return "none";
}

/** 리스트 내부 정렬은 리스트 카드만 단독 선택한 명시적인 상태에서만 시작한다. */
export function shouldStartListReorder(
  selectedIds: ReadonlySet<string>,
  listId: string,
): boolean {
  return selectedIds.size === 1 && selectedIds.has(listId);
}

interface AppendSceneReferenceCardsOptions {
  cards: SceneCard[];
  edges: SceneEdge[];
  refs: SceneRef[];
  center: { x: number; y: number };
  connectToGenerationIds?: readonly string[];
  makeId: () => string;
  cardWidth: number;
  cardHeight: number;
  gap?: number;
  grid?: number;
}

export interface AppendedSceneReferenceCards {
  cards: SceneCard[];
  edges: SceneEdge[];
  createdCards: SceneCard[];
  connectedTargetIds: string[];
}

/** 레퍼런스 카드 배치와 선택 생성카드 연결을 DOM/API 없이 계산한다. */
export function appendSceneReferenceCards({
  cards,
  edges,
  refs,
  center,
  connectToGenerationIds,
  makeId,
  cardWidth,
  cardHeight,
  gap = 20,
  grid = SCENE_GRID,
}: AppendSceneReferenceCardsOptions): AppendedSceneReferenceCards {
  if (!refs.length) {
    return { cards, edges, createdCards: [], connectedTargetIds: [] };
  }

  const requestedTargets = connectToGenerationIds || [];
  const singleTarget =
    requestedTargets.length === 1
      ? cards.find(
          (card) => card.id === requestedTargets[0] && card.kind === "generation",
        )
      : undefined;
  let centerX = center.x;
  let centerY = center.y;
  if (singleTarget) {
    const inputCount = edges.filter((edge) => edge.to === singleTarget.id).length;
    centerX = singleTarget.x - (cardWidth + 40) + cardWidth / 2;
    centerY = singleTarget.y + cardHeight / 2 + inputCount * (cardHeight + gap);
  }

  const step = cardWidth + gap;
  const startX = centerX - cardWidth / 2 - ((refs.length - 1) * step) / 2;
  const createdCards: SceneCard[] = refs.map((ref, index) => ({
    id: makeId(),
    kind: "reference",
    x: snapSceneGrid(startX + index * step, grid),
    y: snapSceneGrid(centerY - cardHeight / 2, grid),
    refs: [ref],
  }));
  const nextCards = [...cards, ...createdCards];
  const connectedTargetIds = requestedTargets.filter((targetId) =>
    nextCards.some((card) => card.id === targetId && card.kind === "generation"),
  );
  if (!connectedTargetIds.length) {
    return {
      cards: nextCards,
      edges,
      createdCards,
      connectedTargetIds,
    };
  }

  const seen = new Set(edges.map((edge) => `${edge.from}>${edge.to}`));
  const additions: SceneEdge[] = [];
  for (const card of createdCards) {
    for (const targetId of connectedTargetIds) {
      const key = `${card.id}>${targetId}`;
      if (seen.has(key)) continue;
      seen.add(key);
      additions.push({ id: makeId(), from: card.id, to: targetId });
    }
  }

  return {
    cards: nextCards,
    edges: additions.length ? [...edges, ...additions] : edges,
    createdCards,
    connectedTargetIds,
  };
}

export function partitionSceneDropFiles<T extends { name: string }>(files: readonly T[]): {
  sceneFile: T | null;
  mediaFiles: T[];
} {
  const sceneFiles = files.filter((file) => /\.json$/i.test(file.name));
  const mediaFiles = files.filter((file) => !/\.json$/i.test(file.name));
  return {
    sceneFile: mediaFiles.length === 0 ? sceneFiles[0] ?? null : null,
    mediaFiles,
  };
}

/**
 * 끌기 전의 좌표로 되감은 스냅샷 — 카드는 origins 의 자리, 그룹은 rects 의 네모로. 달라진 것이 없으면 받은 객체를 그대로 돌려준다.
 * 되돌리기 묶음(useSceneHistory.beginGesture)의 시작점을 만들 때 쓴다: 끄는 중에 낀 저장이 좌표를 이미 옮겨 놓았어도
 * 그 밖의 값(생성 결과 등)은 두고 좌표만 끌기 전으로 돌린다.
 */
export function rewindSceneMove<
  Snapshot extends { cards: SceneCard[]; groups: { id: string; rect?: { x: number; y: number; w: number; h: number } }[] },
>(
  snapshot: Snapshot,
  origins: Readonly<Record<string, { x: number; y: number }>>,
  rects: ReadonlyMap<string, { x: number; y: number; w: number; h: number }>,
): Snapshot {
  const cardMoved = snapshot.cards.some((card) => {
    const origin = origins[card.id];
    return !!origin && (card.x !== origin.x || card.y !== origin.y);
  });
  const rectMoved = snapshot.groups.some((group) => {
    const origin = rects.get(group.id);
    return !!origin && !!group.rect && (group.rect.x !== origin.x || group.rect.y !== origin.y);
  });
  if (!cardMoved && !rectMoved) return snapshot;
  return {
    ...snapshot,
    cards: cardMoved
      ? snapshot.cards.map((card) => (origins[card.id] ? { ...card, x: origins[card.id].x, y: origins[card.id].y } : card))
      : snapshot.cards,
    groups: rectMoved
      ? snapshot.groups.map((group) => {
          const origin = rects.get(group.id);
          return origin && group.rect ? { ...group, rect: { ...origin } } : group;
        })
      : snapshot.groups,
  };
}

export function moveCardsFromOrigins(
  cards: SceneCard[],
  origins: Readonly<Record<string, { x: number; y: number }>>,
  anchorId: string,
  anchor: { x: number; y: number },
  dx: number,
  dy: number,
  grid = SCENE_GRID,
): { cards: SceneCard[]; dx: number; dy: number; changed: boolean } {
  const snappedDx = snapSceneGrid(anchor.x + dx, grid) - anchor.x;
  const snappedDy = snapSceneGrid(anchor.y + dy, grid) - anchor.y;
  const currentAnchor = cards.find((card) => card.id === anchorId);
  const changed =
    !currentAnchor ||
    currentAnchor.x !== anchor.x + snappedDx ||
    currentAnchor.y !== anchor.y + snappedDy;

  if (!changed) return { cards, dx: snappedDx, dy: snappedDy, changed: false };

  return {
    cards: cards.map((card) =>
      origins[card.id]
        ? {
            ...card,
            x: origins[card.id].x + snappedDx,
            y: origins[card.id].y + snappedDy,
          }
        : card,
    ),
    dx: snappedDx,
    dy: snappedDy,
    changed: true,
  };
}

interface ScenePoint {
  x: number;
  y: number;
}

interface SceneRect extends ScenePoint {
  w: number;
  h: number;
}

export function updateSceneEjectedCards(
  current: Set<string>,
  memberFrames: ReadonlyMap<string, SceneRect>,
  cardCenters: ReadonlyMap<string, ScenePoint>,
  speed: number,
  ejectSpeed: number,
): { ejected: Set<string>; changed: boolean } {
  let ejected = current;
  let changed = false;
  for (const [cardId, frame] of memberFrames) {
    const center = cardCenters.get(cardId);
    if (!center) continue;
    const outside =
      center.x < frame.x ||
      center.x > frame.x + frame.w ||
      center.y < frame.y ||
      center.y > frame.y + frame.h;
    if (ejected.has(cardId)) {
      if (!outside) {
        if (!changed) ejected = new Set(current);
        ejected.delete(cardId);
        changed = true;
      }
    } else if (outside && speed > ejectSpeed) {
      if (!changed) ejected = new Set(current);
      ejected.add(cardId);
      changed = true;
    }
  }
  return { ejected, changed };
}

export function buildSelectedConnections(
  cards: SceneCard[],
  edges: SceneEdge[],
  selectedIds: Iterable<string>,
  makeId: () => string,
): SceneEdge[] {
  const picked = [...selectedIds]
    .map((id) => cards.find((card) => card.id === id))
    .filter((card): card is SceneCard => !!card)
    .sort((a, b) => (a.x !== b.x ? a.x - b.x : a.y - b.y));
  if (picked.length < 2) return [];

  const byId = new Map(cards.map((card) => [card.id, card] as const));
  const existing = new Set(edges.map(sceneEdgeKey));
  const additions: SceneEdge[] = [];

  for (let index = 0; index < picked.length - 1; index++) {
    const left = picked[index];
    const right = picked[index + 1];
    let from = left;
    let to = right;

    if (!canConnect(left, right, byId, edges)) {
      if (!canConnect(right, left, byId, edges)) continue;
      from = right;
      to = left;
    }

    const set = to.kind === "comfy" && from.kind === "set";
    const bound = to.kind === "comfy" && !set && comfyBound(to.comfyCfg);
    const comfyInput = bound ? selectComfyInput(from, to, byId, [...edges, ...additions]) : undefined;
    if (bound && (comfyInput === undefined || (comfyInput !== "" && [...edges, ...additions].some(edge => edge.to === to.id && edge.comfyInput === comfyInput)))) continue;
    const binding = set ? { role: "set" as const } : comfyInput ? { comfyInput } : bound ? { role: "ref" as const } : {};
    const key = sceneEdgeKey({ from: from.id, to: to.id, ...binding });
    if (existing.has(key)) continue;
    existing.add(key);
    additions.push({ id: makeId(), from: from.id, to: to.id, ...binding });
  }

  return additions;
}

// 붙여넣은 카드는 결과까지 그대로 온다(Jay A안 2026-11-23 — 전엔 '설정만 복제', 2026-08-18).
//  같은 생성물을 여러 카드가 보여도 된다: 폴더 창 끌어 놓기도 그렇고, 생성 연결은 카드 id 로 잇는다.
//  진행 중인 것만 원래 카드에 남긴다 — 응답 전 생성 표식(pendingGenerationAttempts)과 그 번호, comfy 실행 번호(runId)·실행 중 상태.
//  복사본에 남기면 그 응답·실행을 받지 못해 '생성 중'에 갇힌다. 남은 결과가 없으면 빈 카드("완료"로 보이는 유령 카드 방지).
function withoutInFlight(card: SceneCard): SceneCard {
  if (card.kind !== "generation" && card.kind !== "comfy") return card;
  let next = card;
  const attempts = card.pendingGenerationAttempts || [];
  if (attempts.length) {
    const kept = withoutVariants(card, new Set(attempts.map((attempt) => attempt.generationId)));
    next = { ...kept, pendingGenerationAttempts: [], status: kept.genIds?.length ? card.status : "empty" };
  }
  if (next.kind === "comfy") {
    const [settled] = settleComfyRunning([next]);
    next = settled.comfyCfg ? { ...settled, comfyCfg: { ...settled.comfyCfg, runId: undefined } } : settled;
  }
  return next;
}

export function copySceneSelection(
  cards: SceneCard[],
  edges: SceneEdge[],
  selectedIds: Iterable<string>,
): SceneClipboard {
  const selected = new Set(selectedIds);
  const pages = new Set(cards.filter(card => card.kind === "page").map(card => card.id));
  pages.forEach(id => selected.delete(id));
  return {
    cards: cards.filter((card) => selected.has(card.id)).map((card) => ({ ...card })),
    edges: edges
      .filter((edge) => selected.has(edge.from) && selected.has(edge.to))
      .map((edge) => ({ ...edge })),
    inEdges: edges
      .filter((edge) => !pages.has(edge.from) && !selected.has(edge.from) && selected.has(edge.to))
      .map((edge) => ({ ...edge })),
  };
}

// 붙여넣기 기준점 — 마우스가 캔버스 위에 있을 때 그 지점(캔버스 좌표)에 묶음 중심을 맞춘다.
// 카드 크기(w/h)가 없는 카드는 기본 크기로 중심을 어림한다(레퍼런스는 자동 높이라 근사치).
export interface ScenePastePoint {
  x: number;
  y: number;
  cardWidth: number;
  cardHeight: number;
}

export function pasteSceneClipboard(
  currentCards: SceneCard[],
  currentEdges: SceneEdge[],
  clipboard: SceneClipboard,
  makeId: () => string,
  grid = SCENE_GRID,
  at?: ScenePastePoint,
  hiddenIds: ReadonlySet<string> = new Set(), // 접힌 그룹의 숨은 멤버 — 보이지 않으니 겹침으로 치지 않는다
): {
  cards: SceneCard[];
  edges: SceneEdge[];
  pastedCardIds: Set<string>;
  nextClipboard: SceneClipboard;
  shift: number;
  reason?: string;
} {
  // 기준점이 주어지면 복사한 묶음의 상대 배치는 유지한 채, 묶음 전체의 중심이 그 지점에
  const pages = new Set([...currentCards, ...clipboard.cards].filter(card => card.kind === "page").map(card => card.id));
  clipboard = { cards: clipboard.cards.filter(card => card.kind !== "page"),
    edges: clipboard.edges.filter(edge => !pages.has(edge.from) && !pages.has(edge.to)),
    inEdges: clipboard.inEdges.filter(edge => !pages.has(edge.from) && !pages.has(edge.to)) };
  // 오도록 평행이동량(dx, dy)을 먼저 정한다. 없으면 기존처럼 원본 자리 기준(이동량 0).
  let dx = 0;
  let dy = 0;
  if (at && clipboard.cards.length) {
    const left = Math.min(...clipboard.cards.map((card) => card.x));
    const top = Math.min(...clipboard.cards.map((card) => card.y));
    const right = Math.max(...clipboard.cards.map((card) => card.x + (card.w ?? at.cardWidth)));
    const bottom = Math.max(...clipboard.cards.map((card) => card.y + (card.h ?? at.cardHeight)));
    dx = at.x - (left + right) / 2;
    dy = at.y - (top + bottom) / 2;
  }

  const baseOffset = grid * 2;
  // 마우스 기준이면 정확히 그 지점(shift 0)부터 시도하고, 기존 카드와 겹칠 때만 어긋나게 민다.
  let shift = at ? 0 : baseOffset;
  for (let step = at ? 0 : 1; step <= 20; step++) {
    shift = baseOffset * step;
    const fullyOverlaps = clipboard.cards.some((copied) =>
      currentCards.some(
        (current) =>
          !hiddenIds.has(current.id) &&
          Math.abs(copied.x + dx + shift - current.x) < grid &&
          Math.abs(copied.y + dy + shift - current.y) < grid,
      ),
    );
    if (!fullyOverlaps) break;
  }

  const idMap = new Map<string, string>();
  const pastedCards = clipboard.cards.map((card) => {
    const id = makeId();
    idMap.set(card.id, id);
    return { ...card, id, x: card.x + dx + shift, y: card.y + dy + shift };
  });
  const remappedCards = pastedCards.map((card) => {
    let next = card;
    if (card.kind === "input" && card.channel && idMap.has(card.channel))
      next = { ...next, channel: idMap.get(card.channel) };
    if (card.kind === "list" && card.listOrder)
      next = { ...next, listOrder: card.listOrder.map((id) => idMap.get(id) || id) };
    // 리스트의 '개별로 펼친' 목록도 새 카드 번호로(아래 렌더 '제외' 목록과 같은 이유)
    if (card.kind === "list" && card.listSplit)
      next = { ...next, listSplit: card.listSplit.map((id) => idMap.get(id) || id) };
    // 렌더 노드의 '렌더 제외' 목록도 새 카드 번호로. 같이 복사한 생성카드는 새 번호를 받으므로
    // 안 바꾸면 빼놨던 체크가 전부 풀린다. 이번 복사에 없던 번호는 원래 카드를 가리키므로 그대로.
    if (card.kind === "render" && card.unchecked)
      next = { ...next, unchecked: card.unchecked.map((id) => idMap.get(id) || id) };
    return withoutInFlight(next);
  });
  const internalEdges = clipboard.edges.map((edge) => ({
    ...edge,
    id: makeId(),
    from: idMap.get(edge.from)!,
    to: idMap.get(edge.to)!,
  }));
  const currentIds = new Set(currentCards.map((card) => card.id));
  const sharedInputEdges = clipboard.inEdges
    .filter((edge) => currentIds.has(edge.from) && idMap.has(edge.to))
    .map((edge) => ({ ...edge, id: makeId(), to: idMap.get(edge.to)! }));

  const cards = [...currentCards, ...remappedCards];
  const byId = new Map(cards.map(card => [card.id, card]));
  const additions: SceneEdge[] = [];
  const pasted = [...internalEdges, ...sharedInputEdges];
  for (const edge of pasted) {
    const from = byId.get(edge.from), to = byId.get(edge.to);
    if (!from || !to) continue;
    if (to.kind === "kt" && (from.kind === "set" || from.kind === "list")
      && !canConnect(from, to, byId, [...currentEdges, ...pasted]))
      return { cards: currentCards, edges: currentEdges, pastedCardIds: new Set(), nextClipboard: clipboard, shift: 0,
        reason: t("KT에 SET을 붙여넣을 수 없습니다. 허브 버전과 List 입력을 확인하세요.") };
    if (to.kind === "comfy" && comfyBound(to.comfyCfg)
      && (!canConnect(from, to, byId, [...currentEdges, ...additions])
        || (edge.comfySourceIndex !== undefined && (!isComfySourceIndex(edge.comfySourceIndex) || comfyRoleBindings(to.comfyCfg)))
        || selectComfyInput(from, to, byId, [...currentEdges, ...additions], edge.role === "set" ? "$set" : edge.comfyInput ?? "") === undefined))
      return { cards: currentCards, edges: currentEdges, pastedCardIds: new Set(), nextClipboard: clipboard, shift: 0,
        reason: "붙여넣을 Comfy 선의 역할·종류·목적을 확인하세요 — 회색 입력에는 연결할 수 없습니다" };
    additions.push(edge);
  }
  return {
    cards,
    edges: [...currentEdges, ...additions],
    pastedCardIds: new Set(remappedCards.map((card) => card.id)),
    nextClipboard: {
      edges: clipboard.edges,
      inEdges: clipboard.inEdges,
      cards: clipboard.cards.map((card) => ({
        ...card,
        x: card.x + shift,
        y: card.y + shift,
      })),
    },
    shift,
  };
}
