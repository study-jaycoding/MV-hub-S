// 마퀴(러버밴드) 선택 공용 — 생성 그리드(.gen-cell)·에셋 그리드(.asset-cell)가 동일하게 쓰던
// '사각형 계산 + 셀 AABB 교차 수집' 로직. 차이는 셀 셀렉터와 key(문자열 id / 숫자 idx)뿐이라 매개변수화.
// (구성보드 HistoryBoard 는 zoom 보정이 있어 별도 — 이 util 미사용.)

export type MarqueeRect = { l: number; t: number; w: number; h: number };
export type MarqueeBounds = { x0: number; y0: number; x1: number; y1: number };

export interface SceneMarqueeCard<Key> {
  id: Key;
  /** 캔버스 좌표의 실제 border-box(스포트라이트 변환 포함, 포트·그림자·이름표 제외). */
  box: MarqueeBounds;
  hidden?: boolean;
  collapsedMember?: boolean;
  /** immovableSceneCardIds: 잠긴 그룹 멤버와 잠긴 메모/그리기 등. */
  locked?: boolean;
  /** DOM 판에서도 대상이 아닌 카드(잘못된 선·컬링 등). GPU 미승격 여부가 아니다. */
  excluded?: boolean;
}

export interface SceneMarqueeTargets<Key, Group> {
  cards: Iterable<SceneMarqueeCard<Key>>;
  /** 펼친 틀 또는 접힌 막대. DOM 경로처럼 잠긴 그룹 자체도 선택할 수 있다. */
  groups: Iterable<{ id: Group; box: MarqueeBounds }>;
}

export interface SceneMarqueeHits<Key, Group> {
  cardIds: Set<Key>;
  groupIds: Set<Group>;
}

/** queryRect는 경계 닿음을 빠뜨리지 않는 후보 질의다. 최신 상자·제외 조건으로 최종 판정은 여기서 한다. */
export function sceneMarqueeHits<Key, Group>(
  bounds: MarqueeBounds,
  targets: SceneMarqueeTargets<Key, Group>,
  queryRect?: (bounds: MarqueeBounds) => SceneMarqueeTargets<Key, Group>,
): SceneMarqueeHits<Key, Group> {
  const candidates = queryRect ? queryRect(bounds) : targets;
  const cardIds = new Set<Key>();
  const groupIds = new Set<Group>();
  for (const card of candidates.cards) {
    if (!card.hidden && !card.collapsedMember && !card.locked && !card.excluded
      && hitsBounds(card.box, bounds, "intersect")) cardIds.add(card.id);
  }
  for (const group of candidates.groups) {
    if (hitsBounds(group.box, bounds, "contain")) groupIds.add(group.id);
  }
  return { cardIds, groupIds };
}

// 시작점~현재 커서로 마퀴 사각형(그리드 기준·스크롤 보정)과 뷰포트 경계(교차 판정용)를 계산.
export function computeMarquee(
  grid: HTMLElement,
  start: { x: number; y: number },
  e: { clientX: number; clientY: number },
): { rect: MarqueeRect; b: { x0: number; y0: number; x1: number; y1: number } } {
  const gr = grid.getBoundingClientRect();
  const x0 = Math.min(start.x, e.clientX),
    y0 = Math.min(start.y, e.clientY);
  const x1 = Math.max(start.x, e.clientX),
    y1 = Math.max(start.y, e.clientY);
  return {
    rect: { l: x0 - gr.left + grid.scrollLeft, t: y0 - gr.top + grid.scrollTop, w: x1 - x0, h: y1 - y0 },
    b: { x0, y0, x1, y1 },
  };
}

// 마퀴 경계와 교차하는 셀들의 key 를 base 선택에 더해 반환. keyOf 가 셀 엘리먼트의 식별자를 뽑는다
// (null/undefined 면 제외). 결과는 호출측이 setSelected/onSelectedChange 로 적용.
/** 잡는 기준. intersect=살짝만 걸쳐도(카드), contain=완전히 감쌌을 때만(그룹처럼 큰 대상). */
export type MarqueeHitMode = "intersect" | "contain";

function hitsBounds(box: MarqueeBounds, bounds: MarqueeBounds, mode: MarqueeHitMode): boolean {
  return mode === "contain"
    ? box.x0 >= bounds.x0 && box.x1 <= bounds.x1 && box.y0 >= bounds.y0 && box.y1 <= bounds.y1
    : box.x1 >= bounds.x0 && box.x0 <= bounds.x1 && box.y1 >= bounds.y0 && box.y0 <= bounds.y1;
}

export function marqueeHits<K>(
  grid: HTMLElement,
  cellSelector: string,
  b: { x0: number; y0: number; x1: number; y1: number },
  base: Iterable<K>,
  keyOf: (el: HTMLElement) => K | null | undefined,
  mode: MarqueeHitMode = "intersect",
): Set<K> {
  const hit = new Set<K>(base);
  grid.querySelectorAll(cellSelector).forEach((node) => {
    const el = node as HTMLElement;
    const r = el.getBoundingClientRect();
    const ok = hitsBounds({ x0: r.left, y0: r.top, x1: r.right, y1: r.bottom }, b, mode);
    if (ok) {
      const k = keyOf(el);
      if (k != null) hit.add(k);
    }
  });
  return hit;
}

/** 마퀴 결과를 기존 선택과 합칠지, 교체할지, 빈 결과에서 유지할지를 순수 계산한다. */
export function resolveMarqueeSelection<K>(
  previous: ReadonlySet<K>,
  hits: ReadonlySet<K>,
  additive: boolean,
  preserveOnEmpty: boolean,
): Set<K> {
  if (additive) return new Set([...previous, ...hits]);
  if (hits.size) return new Set(hits);
  return preserveOnEmpty ? new Set(previous) : new Set();
}
