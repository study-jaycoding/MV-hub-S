// SceneBoard 에서 추출한 순수 파생 계산 — React·ref·DOM·fetch·localStorage 없이 인자만으로 결과를 낸다.
//  domain(순수) 계층: 입력→출력만. 그래서 단위 테스트가 쉽다(ARCHITECTURE.md 참고).
//  · reconcileRefs: 연결로 모은 참조(target)와 기존 참조(existing)를 병합. from_card 규칙으로 유령 참조 방지.
//  · pruneGroups: 삭제된/유령 카드 id 를 그룹 멤버에서 빼고 빈 그룹 제거.
import type { SceneCard, SceneRef, SceneGroup } from "./scenes";

export const CARD_W = 152;
export const CARD_H = 130;

// 캔버스 보기 창 Layout(Jay 12-10) — 어셋 그래프 cardFrame 과 같은 규칙: square = 폭×폭 · wide = 16:9 ·
//  masonry = 그림 비율 그대로(넓은 그림은 낮게, 세로 그림은 폭×폭 안에서 좁게 — 104px 아래로는 안 좁힌다, 카드 단추 자리)
export type CanvasCardShape = "square" | "masonry" | "wide";
export function canvasCardFrame(shape: CanvasCardShape, w: number, ratio: number): { w: number; h: number } {
  if (shape === "square") return { w, h: w };
  if (shape === "wide") return { w, h: Math.round(w * 9 / 16) };
  const r = Math.min(4, Math.max(ratio, Math.min(w, 104) / w));
  return r >= 1 ? { w, h: Math.round(w / r) } : { w: Math.round(w * r), h: w };
}

// 보기 창 모양·크기를 따르는 카드 — 결과(또는 생성 중)가 붙은 손 안 댄 생성 카드 · 한 장짜리 레퍼런스(Jay 12-10 추천 ①③).
//  shortcut: 손댄 표시 칸이 없어 처음 크기(새 카드 180×150 = canvas/edits newCard · 옛 기본 CARD_W×CARD_H · 크기 없음)를 손 안 댄 것으로 본다 —
//  손으로 정확히 그 크기로 맞추면 다시 따른다. 카드에 손댐 표시 칸이 생기면 그것으로 바꿀 것
export function followsCanvasCardShape(c: SceneCard): boolean {
  if (c.kind === "reference") return (c.refs?.length ?? 0) <= 1;
  if (c.kind !== "generation" || !c.genId) return false;
  return (c.w == null && c.h == null) || (c.w === 180 && c.h === 150) || (c.w === CARD_W && c.h === CARD_H);
}
export const GROUP_PADDING = 16;
export const GROUP_HEADER_HEIGHT = 26;
export const GROUP_COLLAPSED_WIDTH = 200;

export interface SceneRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface SceneGroupView {
  g: SceneGroup;
  frame: SceneRect;
  bar: SceneRect;
}

type CardSize = (card: SceneCard) => { w: number; h: number };

export function groupRectFromCards(
  cardIds: readonly string[],
  cardsById: ReadonlyMap<string, SceneCard>,
  cardSize: CardSize,
  excludedIds: ReadonlySet<string> = new Set(),
): SceneRect | undefined {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let count = 0;

  for (const id of cardIds) {
    if (excludedIds.has(id)) continue;
    const card = cardsById.get(id);
    if (!card) continue;
    const size = cardSize(card);
    count++;
    minX = Math.min(minX, card.x);
    minY = Math.min(minY, card.y);
    maxX = Math.max(maxX, card.x + size.w);
    maxY = Math.max(maxY, card.y + size.h);
  }
  if (!count) return undefined;
  return {
    x: minX - GROUP_PADDING,
    y: minY - GROUP_PADDING - GROUP_HEADER_HEIGHT,
    w: maxX - minX + GROUP_PADDING * 2,
    h: maxY - minY + GROUP_PADDING * 2 + GROUP_HEADER_HEIGHT,
  };
}

// 손상된 묶음 거르기 — 저장된 씬의 groups 에 묶음 모양이 아닌 항목(cardIds 가 배열이 아님)이 섞이면 묶음 테두리 계산·카드 끌기가
//  순회하다 캔버스 전체가 멈춘다(2026-11-11 실제 씬: 연결선 357개가 groups 에 들어 있었다 — docs/status/캔버스_손상묶음_2026-11-11.md).
//  그런 항목만 버린다(씬 파일 가져오기 scenes.ts 와 같은 판정). 모두 멀쩡하면 같은 배열을 그대로 — 바뀜 비교가 참조로 한다. 같은 입력엔 같은 결과.
const liveGroupsMemo = new WeakMap<readonly SceneGroup[], SceneGroup[]>();
const isLiveGroup = (group: SceneGroup) => !!group && typeof group === "object" && typeof group.id === "string" && Array.isArray(group.cardIds);
export function liveSceneGroups(groups: readonly SceneGroup[] | undefined): SceneGroup[] {
  if (!Array.isArray(groups)) return [];
  if (groups.every(isLiveGroup)) return groups as SceneGroup[];
  let kept = liveGroupsMemo.get(groups);
  if (!kept) {
    kept = groups.filter(isLiveGroup);
    liveGroupsMemo.set(groups, kept);
  }
  return kept;
}

// 접힌 그룹의 멤버 — 화면에서 숨어 있어 놓기 재배정·다른 그룹 크기 조절·정렬·붙여넣기 판정에서 건드리지 않는다(12-11 Jay: 접힌 그룹 근처에 놓은 노드가 사라짐).
export function collapsedMemberIds(groups: readonly SceneGroup[], exceptGroupId?: string): Set<string> {
  const ids = new Set<string>();
  for (const group of groups) if (group.collapsed && group.id !== exceptGroupId) for (const id of group.cardIds) ids.add(id);
  return ids;
}

export function unionSceneRects(a: SceneRect, b: SceneRect): SceneRect {
  const x = Math.min(a.x, b.x);
  const y = Math.min(a.y, b.y);
  const right = Math.max(a.x + a.w, b.x + b.w);
  const bottom = Math.max(a.y + a.h, b.y + b.h);
  return { x, y, w: right - x, h: bottom - y };
}

export function groupFrame(
  group: SceneGroup,
  cardsById: ReadonlyMap<string, SceneCard>,
  cardSize: CardSize,
  excludedIds: ReadonlySet<string> = new Set(),
): SceneRect | null {
  const memberRect = groupRectFromCards(group.cardIds, cardsById, cardSize, excludedIds);
  if (!group.rect) return memberRect ?? null;
  return memberRect ? unionSceneRects(group.rect, memberRect) : group.rect;
}

export function deriveGroupViews(
  groups: readonly SceneGroup[],
  cardsById: ReadonlyMap<string, SceneCard>,
  cardSize: CardSize,
  excludedIds: ReadonlySet<string> = new Set(),
): SceneGroupView[] {
  const views: SceneGroupView[] = [];
  for (const g of groups) {
    const frame = groupFrame(g, cardsById, cardSize, excludedIds);
    if (!frame) continue;
    views.push({
      g,
      frame,
      bar: {
        x: frame.x,
        y: frame.y,
        w: GROUP_COLLAPSED_WIDTH,
        h: GROUP_HEADER_HEIGHT,
      },
    });
  }
  return views;
}

// 기존 refs(프롬프트에서 재정렬됐을 수 있음)의 순서를 보존하며, 새 연결은 뒤에 붙이고 끊긴 건 뺀다.
// ★'직접' 넣은 참조(from_card 없음 — @생성물·드래그 asset 등)는 엣지와 무관하게 보존한다.
//   레퍼런스 카드/리스트가 제공한 참조(from_card:true)는 그 소스가 바뀌면(target 에서 빠지면) 함께 사라진다 —
//   안 그러면 옛 레퍼런스 카드(비디오 등)를 끊고 다른 걸 연결해도 옛 참조가 유령으로 남아 생성에 섞였다.
//   (from_card 는 gatherTarget 이 연결로 모은 참조에만 붙는다. 없으면 사용자가 손으로 넣은 것이라 보존.)
// listed = target 중 List 로 온 참조(같은 객체). 그 새 참조는 List 차례 자리에 끼운다 — 결과가 늦게 온 List 항목도 List 번호 = @image 번호
//  (묶음 리뷰 8 A1). 이미 있는 연결 참조가 target 차례 그대로일 때만 — 손으로 순서를 바꿨으면 옛 규칙대로 뒤에 붙인다.
export function reconcileRefs(existing: SceneRef[], target: SceneRef[], listed?: ReadonlySet<SceneRef>): SceneRef[] {
  const key = (r: SceneRef) => r.file_path + "#" + (r.source_gen_id || "");
  const pool = [...target];
  const result: SceneRef[] = [];
  const at = new Map<SceneRef, number>(); // result 항목 → target 자리
  for (const r of existing) {
    let i = pool.findIndex((t) => key(t) === key(r));
    // KT 결과 한 개의 원본 저장은 연결 변경이 아니다. 일반 다중 출력은 경로까지 계속 대조한다.
    if (i < 0 && r.source_gen_id && r.file_path.startsWith("/api/app-windows/kt-results/"))
      i = pool.findIndex(t => t.source_gen_id === r.source_gen_id && t.file_path.startsWith("/media/"));
    if (i >= 0) {
      const linked = pool.splice(i, 1)[0];
      // ★수동으로 넣은 참조(!from_card)는 연결이 같은 파일을 제공해도 수동 표식을 유지한다 —
      //  안 그러면 연결 해제 때 수동 참조까지 사라진다. from_card 참조만 연결본으로 갱신.
      const kept = r.from_card ? linked : r.file_path === linked.file_path ? r
        : { ...linked, ...r, file_path: linked.file_path, thumb: linked.thumb, from_card: r.from_card };
      result.push(kept);
      at.set(kept, target.indexOf(linked));
    } else if (!r.from_card) {
      result.push(r); // 연결에서 온 게 아닌 수동 참조(@생성물·드래그 asset)는 보존
    }
    // 그 외(연결이 끊긴 레퍼런스 카드/리스트 참조)는 제거
  }
  const placed = [...at.values()];
  const inOrder = placed.every((value, i) => i === 0 || placed[i - 1] < value);
  for (const ref of pool) {
    const index = target.indexOf(ref);
    const before = inOrder && listed?.has(ref) ? result.findIndex((r) => (at.get(r) ?? -1) > index) : -1;
    if (before < 0) result.push(ref);
    else result.splice(before, 0, ref);
    at.set(ref, index);
  }
  return result;
}

// 삭제된 카드를 그룹 멤버에서 빼고 빈 그룹은 제거. existing=현재 존재하는 카드 id —
//  손상/구버전 씬의 유령 멤버 id 도 함께 정리(rect 만 남은 빈 그룹 잔존 방지).
export function pruneGroups(
  gs: SceneGroup[],
  removed: Set<string>,
  existing: Set<string>,
): SceneGroup[] {
  return gs
    .map((g) => ({ ...g, cardIds: g.cardIds.filter((id) => !removed.has(id) && existing.has(id)) }))
    .filter((g) => g.cardIds.length > 0);
}
