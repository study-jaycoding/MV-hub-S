// 어셋 [그래프] 배치 — 가운데(지금 폴더) → 안쪽 원 = 점(키워드·태그) → 카드는 이어진 점 둘레에 자연스럽게(Jay 시안 v9·v10).
//  · 점은 안쪽 타원에 고정(끌어 옮긴 점은 그 자리, 원 크기를 따라 같이 커지고 작아진다) — 자리의 절반은 고르게, 절반은 자기 카드가 많은 점에 더(시안 v11 처럼 둘레에 고루), 많은 순으로 12시부터 시계 방향.
//  · 카드는 힘으로 놓는다: 이어진 점으로 끌림(키워드 = 모든 이음, 태그 = 주 태그 세게·나머지 약하게) + 사각형 안 겹치기 + 다른 묶음끼리 밀기
//    + 가운데 쪽으로 너무 들어오지 않기. 끌어 옮긴 카드(pins)는 그 자리에 고정된 채 다른 카드를 민다.
//  · **결정적**이다 — 같은 자료·값이면 늘 같은 모양(난수 없음, 처음 자리는 순서로 정함). 다시 열 때 같은 모양이어야 '기억'이 된다.
import { NONE_ANCHOR_ID, type GraphGroupBy, type GraphModel } from "./assetGraphModel";

export interface GraphForces { center: number; repel: number; linkStrength: number; linkDistance: number }
export interface Size { w: number; h: number }
export interface Point { x: number; y: number }
export interface GraphGroupBox { anchor: string; x0: number; y0: number; x1: number; y1: number }
/** frame = 고정 자리를 적는 기준 — scale = 지금 점 원 ÷ 기본값 원, anchors = 점마다 기본값 원에서의 자리(옮긴 점은 적힌 자리).
 *  옮긴 점은 적힌 자리 × scale, 옮긴 카드는 적힌 자리 + (제 점의 지금 자리 − 기본값 자리) — 장력으로 원이 커지면 옮긴 것도 같이 간다(Jay 11-26). */
export interface GraphLayout { cards: Map<string, Point>; anchors: Map<string, Point>; boxes: GraphGroupBox[]; frame?: { scale: number; anchors: Map<string, Point> } }

/** rest = 제 점까지 끈의 길이(없으면 d0) — 큰 묶음 원판의 카드는 처음 놓인 거리라 원판이 짓눌리지 않는다. */
interface Body extends Point, Size { id: string; vx: number; vy: number; fixed: boolean; home: string | null; rest?: number }

const TAU = Math.PI * 2;
const GAP = 12; // 몸(카드·점·가운데) 사이 틈
const GROUP_PUSH = 1.0; // 반발력 1 당 다른 묶음 무게중심에서 밀어내는 걸음(픽셀, 가장 가까울 때·식기 전)

/** 겹침 검사용 칸 — 칸 크기가 가장 큰 몸 + 틈 이상이면 겹칠 수 있는 짝은 옆 칸(3×3)에만 있다. 모두와 견주던 것과 결과가 같다. */
function bodyGrid(size: number) {
  const map = new Map<number, (Point & Size)[]>();
  const key = (cx: number, cy: number) => cx * 100003 + cy;
  return {
    add(b: Point & Size) { const k = key(Math.floor(b.x / size), Math.floor(b.y / size)); const list = map.get(k); if (list) list.push(b); else map.set(k, [b]); },
    remove(b: Point & Size, x: number, y: number) { const list = map.get(key(Math.floor(x / size), Math.floor(y / size))); const i = list ? list.indexOf(b) : -1; if (i >= 0) list!.splice(i, 1); },
    some(x: number, y: number, hit: (o: Point & Size) => boolean) {
      const cx = Math.floor(x / size), cy = Math.floor(y / size);
      for (let gx = cx - 1; gx <= cx + 1; gx++) for (let gy = cy - 1; gy <= cy + 1; gy++) for (const o of map.get(key(gx, gy)) ?? []) if (hit(o)) return true;
      return false;
    },
  };
}

/** 카드마다 자리(묶음)를 정하는 점 — primary 이음. */
export function homeAnchors(model: GraphModel): Map<string, string> {
  const home = new Map<string, string>();
  for (const link of model.links) if (link.primary && !home.has(link.card)) home.set(link.card, link.anchor);
  return home;
}

/** 장력을 끈 배치에 쓰는 값 — 막대가 잠겨 있으니 막대 값과 상관없이 기본값으로 처음 자리를 정한다. */
const STILL_FORCES: GraphForces = { center: 0.5, repel: 10, linkStrength: 1, linkDistance: 250 };

/** anchorPins = 끌어 옮긴 점의 자리. 그 점의 카드는 처음 자리를 점과 같이 옮겨 시작한다(부채 방향은 원래 자리의 것 — 송이 모양이 그대로).
 *  still = 장력 끔(조절판 단추, Jay 11-26) — 힘 계산 없이 처음 자리(점 둘레 부채·원판)에 놓고 겹침만 푼다. 옮기거나 정렬해도 다른 카드가 힘에 끌려 흩어지지 않는다. */
/** hold = 이번 계산에서 그 자리에 붙잡아 둘 카드·점(지금 보이는 자리 그대로 — 원 배율·적힌 자리와 상관없이). 새 레퍼런스가 들어올 때 원래 보이던 것을
 *  붙잡고 새 카드만 빈 곳에 놓는다(Jay 11-26) — 화면이 이 결과의 frame 으로 고정 자리를 적어 다음 계산부터는 같은 자리가 pins 로 나온다. */
export function layoutGraph(model: GraphModel, groupBy: GraphGroupBy, opts: {
  card: Size; anchor: (id: string) => Size; center: Size; aspect: number; forces: GraphForces;
  pins?: Readonly<Record<string, Point>>; anchorPins?: Readonly<Record<string, Point>>; still?: boolean;
  hold?: { cards: Readonly<Record<string, Point>>; anchors: Readonly<Record<string, Point>> };
}): GraphLayout {
  const { card, pins = {}, anchorPins = {} } = opts;
  const forces = opts.still ? STILL_FORCES : opts.forces;
  const aspect = Math.max(1, Math.min(2.4, opts.aspect || 1));
  const home = homeAnchors(model);
  const order = [...model.anchors].sort((a, b) => (a.id === NONE_ANCHOR_ID ? 1 : 0) - (b.id === NONE_ANCHOR_ID ? 1 : 0));
  const members = new Map(order.map((anchor) => [anchor.id, model.cards.filter((c) => home.get(c.id) === anchor.id)]));

  // 자리 몫 = 절반은 고르게, 절반은 자기 카드 수만큼 — 자기 카드 수로만 나누면 주인 카드가 없는 키워드가 한쪽에 몰려 점·글자가 겹쳤다
  //  (실측 11-25: 매튜 aa·ab 두 점이 한 자리, 400장은 여섯 점이 한 귀퉁이). 몫의 합은 1 이라 한 바퀴를 넘지 않는다.
  const raw = order.map((anchor) => (members.get(anchor.id)?.length ?? 0) + 0.6);
  const rawSum = raw.reduce((sum, value) => sum + value, 0) || 1;
  const shares = raw.map((value) => 0.5 / order.length + 0.5 * value / rawSum);
  const anchorSizes = order.map((anchor) => opts.anchor(anchor.id));

  // 안쪽 원의 크기 — 묶음마다 '카드 둘레 지름'을 둘레에 늘어놓을 만큼(중심 장력이 셀수록 조인다) + 점마다 제 몫의 둘레에 알약이 들어갈 만큼
  // 링크 거리 = 카드가 제 점에서 떨어지는 거리. 30 = 점에 거의 붙음(카드 반 높이 + 틈) · 250 = 기본(전과 같음) · 500 = 기본의 3배쯤.
  //  전에는 비례식이라 작은 값이 카드 크기에 막혀 30 과 250 이 같아 보였고, 큰 값도 여러 키워드에 끌려 안 멀어졌다(실측 11-26: 30·500 모두 평균 286px).
  const nearRest = card.h / 2 + GAP * 2, baseRest = card.w * 0.6 + 14;
  const ld = Math.max(30, Math.min(500, forces.linkDistance));
  // 식은 기본값(250)에서 정확히 baseRest 가 되게 쓴다 — 아래 원 배율(scale)이 기본값에서 딱 1 이어야 옮긴 자리가 소수점 끝까지 그대로다
  const d0 = ld <= 250 ? baseRest - (baseRest - nearRest) * (250 - ld) / 220 : baseRest * (1 + 2.2 * (ld - 250) / 250);
  // 링크 장력이 약할수록 처음 자리를 점에서 멀리 — 끌림이 약하면 그대로 퍼져 남고, 세면 점으로 끌려온다(전에는 0 이면 처음 부채 자리에 머물러 오히려 가까웠다)
  const strength = Math.max(0, Math.min(1, forces.linkStrength));
  const loose = 1 + (1 - strength) * 1.4;
  // 반발력은 카드 사이 틈도 정한다 — 0 = 빽빽(3px) · 10 = 기본(12px, 전과 같음) · 20 = 넓게(21px). 큰 원판 묶음까지 반발력이 눈에 보이게(묶음끼리 미는 힘만으로는
  //  '키워드 없음' 한 묶음이 대부분인 400장에서 효과가 없었다 — 실측 11-26).
  const gap = GAP * (0.25 + 0.075 * Math.max(0, Math.min(20, forces.repel)));
  const perimeterPerR = TAU * (1 + aspect) / 2;
  const tighten = 1 - 0.6 * (Math.max(0, Math.min(1, forces.center)) - 0.5); // = 1.3 − 0.6·중심, 기본 0.5 에서 정확히 1
  const pillNeed = Math.max(0, ...anchorSizes.map((size, index) => (size.w + 24) / (shares[index] * perimeterPerR)));
  const ringOf = (rest: number, tight: number) => Math.max(Math.max(card.w * 1.6,
    order.reduce((sum, anchor) => sum + (members.get(anchor.id)?.length ? 2 * rest + card.w : 0), 0) / perimeterPerR * 1.05) * tight, pillNeed);
  // 점(키워드·태그) 원 크기도 네 막대 모두에 반응한다(Jay 11-26 B안 — 원 모양은 그대로) — 반발력↑·링크 거리↑·링크 장력↓ = 넓게, 기본값에서 1배.
  //  전에는 원 크기를 중심 장력만 바꿔 나머지 셋은 점을 0px 움직였다(실측 11-26 — 카드만 움직여 '키워드 없음' 묶음만 반응하는 것처럼 보였다).
  const spread = (1 + 0.03 * (Math.max(0, Math.min(20, forces.repel)) - 10)) * (1 + 0.25 * (ld - 250) / 250) * (1 + (1 - strength) * 0.5);
  const R1 = ringOf(d0, tighten) * spread;
  // 기본값(장력 끔과 같은 값: 링크 거리 250 = baseRest·중심 0.5 = 1배·spread 1)의 원 — 옮긴 점·카드는 이 크기 기준으로 적혀 있다(위 GraphLayout.frame)
  const R1ref = ringOf(baseRest, 1), scale = R1 / R1ref;
  const refAnchors = new Map<string, Point>();

  const anchors = new Map<string, Point>();
  const bodies: Body[] = [];
  const centerBody: Body = { id: "@center", x: 0, y: 0, vx: 0, vy: 0, fixed: true, home: null, ...opts.center };
  let acc = 0;
  const angleOf = new Map<string, number>();
  order.forEach((anchor, index) => {
    const share = shares[index];
    const angle = (acc + share / 2) * TAU - Math.PI / 2;
    acc += share;
    angleOf.set(anchor.id, angle);
    const pin = anchorPins[anchor.id], held = opts.hold?.anchors[anchor.id];
    const point = held ?? (pin ? { x: pin.x * scale, y: pin.y * scale } : { x: Math.cos(angle) * R1 * aspect, y: Math.sin(angle) * R1 });
    refAnchors.set(anchor.id, held ? { x: held.x / scale, y: held.y / scale } : pin ?? { x: Math.cos(angle) * R1ref * aspect, y: Math.sin(angle) * R1ref });
    anchors.set(anchor.id, point);
    bodies.push({ id: anchor.id, ...point, vx: 0, vy: 0, fixed: true, home: null, ...anchorSizes[index] });
  });

  // 처음 자리 — 자기 점 바깥쪽으로 부채처럼(순서대로라 결정적). 옮긴 카드는 그 자리.
  const cardBodies: Body[] = [];
  for (const anchor of order) {
    const list = members.get(anchor.id) ?? [];
    const base = anchors.get(anchor.id)!, angle = angleOf.get(anchor.id)!, refBase = refAnchors.get(anchor.id)!;
    // 큰 묶음(40장 넘음)은 해바라기 씨처럼 촘촘한 원판으로 — 부채로 겹겹이 쌓으면 서로 짓눌려 겹침이 남거나(400장 실측 358쌍),
    //  넓게 펴면 긴 나선이 되어 화면에 안 들어왔다. 원판 가운데는 점에서 바깥쪽.
    const disc = list.length > 40 ? Math.sqrt(1.2 / Math.PI) : 0;
    const discR = disc * Math.sqrt(list.length) * (card.h + gap);
    list.forEach((c, index) => {
      // 고정 = 붙잡은 카드는 그 자리 그대로, 옮긴 카드는 적힌 자리 + 제 점이 움직인 만큼
      const held = opts.hold?.cards[c.id], pin = pins[c.id];
      const fixedAt = held ?? (pin ? { x: pin.x + (base.x - refBase.x), y: pin.y + (base.y - refBase.y) } : null);
      const spread = angle + (index - (list.length - 1) / 2) * Math.min(0.62, 4.2 / Math.max(1, list.length));
      const ring = 1.1 + Math.floor(index / 9) * 0.9;
      const seed = angle + index * 2.39996, r = disc * Math.sqrt(index + 0.5);
      const at = disc
        ? { x: base.x + Math.cos(angle) * (d0 * loose + discR) * aspect + Math.cos(seed) * r * (card.w + gap), y: base.y + Math.sin(angle) * (d0 * loose + discR) + Math.sin(seed) * r * (card.h + gap) }
        : { x: base.x + Math.cos(spread) * d0 * ring * loose, y: base.y + Math.sin(spread) * d0 * ring * loose };
      cardBodies.push(fixedAt
        ? { id: c.id, x: fixedAt.x, y: fixedAt.y, vx: 0, vy: 0, fixed: true, home: anchor.id, ...card }
        : { id: c.id, ...at, vx: 0, vy: 0, fixed: false, home: anchor.id, ...card, ...(disc ? { rest: Math.hypot(at.x - base.x, at.y - base.y) } : {}) });
    });
  }
  const byId = new Map(cardBodies.map((b) => [b.id, b]));
  // 장력 끔 — 점마다 카드 칸 격자의 고리(안쪽부터, 가운데 반대쪽 먼저)에 묶음 안 순서대로 앉힌다. 고정 카드·점·가운데·먼저 앉은 카드와 겹치는 칸이면
  //  그 카드만 마지막에 가장 가까운 빈 칸으로 — 다른 카드를 옮겨도 그 칸을 쓰던 카드만 비킨다(자기 칸 번호는 고정 카드까지 센 묶음 안 순서라 안 밀린다).
  //  힘 없이 겹침만 풀었더니 카드 하나 옮길 때 17장이 평균 69px 흩어졌다(실측 11-26 — 켠 때보다 더).
  if (opts.still) {
    const cw = card.w + gap, chh = card.h + gap;
    const takenGrid = bodyGrid(Math.max(card.w, card.h, centerBody.w, centerBody.h, ...bodies.map((b) => Math.max(b.w, b.h))) + gap);
    const taken = { push: (b: Point & Size) => takenGrid.add(b) };
    for (const b of [centerBody, ...bodies, ...cardBodies.filter((b) => b.fixed)]) taken.push(b);
    const fits = (x: number, y: number) => !takenGrid.some(x, y, (o) =>
      Math.abs(o.x - x) < (o.w + card.w) / 2 + gap / 2 && Math.abs(o.y - y) < (o.h + card.h) / 2 + gap / 2);
    const ringOf = (base: Point, k: number) => {
      const outward = Math.atan2(base.y, base.x);
      const turn = (a: number) => Math.abs(((a - outward + Math.PI * 3) % (Math.PI * 2)) - Math.PI);
      const ring: { p: Point; a: number }[] = [];
      for (let i = -k; i <= k; i++) for (let j = -k; j <= k; j++) {
        if (Math.max(Math.abs(i), Math.abs(j)) === k) ring.push({ p: { x: base.x + i * cw, y: base.y + j * chh }, a: turn(Math.atan2(j * chh, i * cw)) });
      }
      ring.sort((a, b) => a.a - b.a);
      return ring.map((r) => r.p);
    };
    const cellsAround = (base: Point, rings: number) => {
      const out: Point[] = [];
      for (let k = 1; k <= rings; k++) out.push(...ringOf(base, k));
      return out;
    };
    // 기다리는 카드 — 점마다 칸 줄(안쪽 고리부터, 앞부분은 늘 같다)과 '여기까지는 다 찼다' 커서. 차지한 칸은 늘기만 해서
    //  한 번 막힌 칸은 계속 막힌다 → 처음부터 다시 훑은 옛 방식과 같은 칸을 고른다(옛 방식: 첫 R0 고리, 다음 R0+3·+5… 80 미만 고리까지).
    const waiting: { body: Body; home: string }[] = [];
    const lanes = new Map<string, { base: Point; cells: Point[]; rings: number; max: number; cursor: number }>();
    for (const anchor of order) {
      const list = members.get(anchor.id) ?? [];
      if (!list.length) continue;
      const base = anchors.get(anchor.id)!, r0 = Math.ceil(Math.sqrt((list.length * 2 + 16) / 4)) + 1;
      const cells = cellsAround(base, r0);
      const first = Math.ceil(Math.sqrt(cells.length / 4)) + 2;
      const max = first >= 80 ? r0 : Math.max(r0, first + 2 * Math.floor((79 - first) / 2));
      lanes.set(anchor.id, { base, cells, rings: r0, max, cursor: 0 });
      list.forEach((c, n) => {
        const body = byId.get(c.id)!;
        if (body.fixed) return;
        const cell = cells[n];
        if (cell && fits(cell.x, cell.y)) { body.x = cell.x; body.y = cell.y; taken.push(body); } else waiting.push({ body, home: anchor.id });
      });
    }
    for (const { body, home } of waiting) {
      const lane = lanes.get(home)!;
      let cell: Point | undefined;
      for (;;) {
        while (lane.cursor < lane.cells.length && !fits(lane.cells[lane.cursor].x, lane.cells[lane.cursor].y)) lane.cursor++;
        if (lane.cursor < lane.cells.length) { cell = lane.cells[lane.cursor]; break; }
        if (lane.rings >= lane.max) break;
        lane.cells.push(...ringOf(lane.base, ++lane.rings));
      }
      if (cell) { body.x = cell.x; body.y = cell.y; }
      taken.push(body);
    }
  }
  const pulls: { body: Body; to: Point; k: number; rest: number }[] = [];
  const linkCount = new Map<string, number>();
  for (const link of model.links) linkCount.set(link.card, (linkCount.get(link.card) ?? 0) + 1);
  const k = 0.09 * strength;
  for (const link of model.links) {
    const body = byId.get(link.card), to = anchors.get(link.anchor);
    if (!body || !to || body.fixed) continue;
    const weight = groupBy !== "keyword"
      ? (link.primary ? 1 : 0.07)
      : 1 / Math.sqrt(linkCount.get(link.card) ?? 1);
    // 카드가 많이 몰린 묶음은 끌림을 줄인다 — 다 같이 한 점으로 당기면 서로 짓눌려 겹침이 남는다
    const crowd = Math.sqrt(Math.max(1, (members.get(body.home ?? "")?.length ?? 1) / 10));
    pulls.push({ body, to, k: k * weight / crowd, rest: link.anchor === body.home && body.rest ? body.rest : d0 });
  }

  const movers = cardBodies.filter((b) => !b.fixed);
  const solids = [centerBody, ...bodies, ...cardBodies.filter((b) => b.fixed)];
  const all = [...movers, ...solids];
  const ticks = opts.still ? 0 : movers.length <= 60 ? 500 : movers.length <= 150 ? 320 : 180;
  const repel = 90 * Math.max(0, forces.repel);
  // 반발력 = 다른 묶음끼리 미는 힘 — 카드끼리(옆 칸만)로는 거의 안 보였다(실측 11-26: 0·20 에서 평균 35~60px). 묶음마다 무게중심을 내고,
  //  카드를 다른 묶음의 무게중심에서 밀어낸다(가까울수록 세게, reach 밖은 0). 묶음 수 × 카드 수라 400장도 가볍다.
  const groupPush = GROUP_PUSH * Math.max(0, forces.repel);
  // 닿는 거리 = 그 묶음의 크기만큼 넓게 — 큰 묶음(원판)은 무게중심이 카드에서 멀어 고정 거리로는 안 닿았다(400장에서 효과 0)
  const reachOf = (count: number) => card.w * 2.5 + Math.sqrt(count) * (card.h + gap) * 0.7;
  const groupOf = new Map(order.map((anchor, index) => [anchor.id, index]));
  const groupCount = order.length;
  const gx = new Float64Array(groupCount), gy = new Float64Array(groupCount), gn = new Float64Array(groupCount);
  const reach = order.map((anchor) => reachOf(members.get(anchor.id)?.length ?? 0)), reach2 = reach.map((r) => r * r);
  const cardGroup = cardBodies.map((b) => groupOf.get(b.home ?? "") ?? -1);
  const moverGroup = movers.map((b) => groupOf.get(b.home ?? "") ?? -1);
  const occupiedGroups = [...new Set(cardGroup.filter(g => g >= 0))].sort((a, b) => a - b);
  const keepOut = R1 * 0.62;
  // 짝 찾기는 격자로 — 한 칸 = 가장 큰 몸 + 틈이라 겹칠 수 있는 짝은 옆 칸에만 있다. 다른 묶음끼리 미는 힘도 옆 칸까지만 본다.
  //  전부 짝지으면 카드 수의 제곱이라 400장에 한 번 200ms 였다(실측 11-25 — 막대를 한 칸 움직일 때마다 멈췄다. 격자 뒤 46ms).
  const cell = Math.max(card.w, card.h, ...all.map((b) => Math.max(b.w, b.h))) + gap;
  const eachPair = (visit: (p: Body, q: Body) => void) => {
    const grid = new Map<number, { x: number; y: number; ids: number[]; near: number[][] | null }>();
    const key = (cx: number, cy: number) => cx * 100003 + cy;
    const cellOf = all.map((b, index) => {
      const x = Math.floor(b.x / cell), y = Math.floor(b.y / cell), k = key(x, y);
      let bucket = grid.get(k);
      if (!bucket) { bucket = { x, y, ids: [], near: null }; grid.set(k, bucket); }
      bucket.ids.push(index);
      return { x, y, bucket };
    });
    // Snapshot neighbors once per occupied cell. Keep i, gx, gy, j visit order and
    // the start-of-pass cell snapshot, including the position-changing correction passes.
    const neighbors = new Map<string, number[][]>();
    for (let i = 0; i < all.length; i++) {
      const { x: cx, y: cy, bucket } = cellOf[i];
      // Numeric keys can alias for distant pins: cache by the actual cell in that case.
      const aliased = cx !== bucket.x || cy !== bucket.y;
      let near = aliased ? neighbors.get(`${cx},${cy}`) : bucket.near;
      if (!near) {
        near = [];
        for (let gx = cx - 1; gx <= cx + 1; gx++) for (let gy = cy - 1; gy <= cy + 1; gy++) {
          const ids = grid.get(key(gx, gy))?.ids;
          if (ids) near.push(ids);
        }
        if (aliased) neighbors.set(`${cx},${cy}`, near); else bucket.near = near;
      }
      const p = all[i];
      for (const ids of near) {
        // Indices inside a bucket are ascending. Skip j <= i without visiting
        // them, preserving the original gx/gy/j order for every remaining pair.
        if (ids[ids.length - 1] <= i) continue;
        let lo = 0, hi = ids.length;
        if (ids[0] <= i) while (lo < hi) { const mid = (lo + hi) >>> 1; if (ids[mid] <= i) lo = mid + 1; else hi = mid; }
        for (let k = lo; k < ids.length; k++) { const q = all[ids[k]]; if (!(p.fixed && q.fixed)) visit(p, q); }
      }
    }
  };
  for (let t = 0; t < ticks; t++) {
    const alpha = Math.pow(0.003, t / ticks);
    for (const { body, to, k: strength, rest } of pulls) {
      const dx = body.x - to.x, dy = body.y - to.y, d = Math.hypot(dx, dy) || 1;
      const f = (d - rest) / d * strength * alpha;
      body.vx -= dx * f; body.vy -= dy * f;
    }
    if (groupPush) {
      // 묶음 무게중심 — 배열로 모은다(틱마다 Map 을 새로 만들지 않는다). 닿는 거리 밖은 제곱근 없이 거른다.
      gx.fill(0); gy.fill(0); gn.fill(0);
      for (let i = 0; i < cardBodies.length; i++) {
        const g = cardGroup[i];
        if (g >= 0) { gx[g] += cardBodies[i].x; gy[g] += cardBodies[i].y; gn[g]++; }
      }
      for (let g = 0; g < groupCount; g++) if (gn[g]) { gx[g] /= gn[g]; gy[g] /= gn[g]; }
      for (let i = 0; i < movers.length; i++) {
        const body = movers[i], own = moverGroup[i];
        for (const g of occupiedGroups) {
          if (g === own || !gn[g]) continue;
          const dx = body.x - gx[g], dy = body.y - gy[g], d2 = dx * dx + dy * dy;
          if (d2 >= reach2[g]) continue;
          const d = Math.sqrt(d2) || 1, f = groupPush * alpha * (1 - d / reach[g]) / d; // 밀어내는 걸음 = groupPush·alpha·(1 - d/reach) 픽셀
          body.vx += dx * f; body.vy += dy * f;
        }
      }
    }
    eachPair((p, q) => {
      const dx = q.x - p.x, dy = q.y - p.y;
      const ox = (p.w + q.w) / 2 + gap - Math.abs(dx), oy = (p.h + q.h) / 2 + gap - Math.abs(dy);
      if (ox > 0 && oy > 0) {
        const pf = p.fixed ? 0 : q.fixed ? 1 : 0.5, qf = q.fixed ? 0 : p.fixed ? 1 : 0.5;
        if (ox * (p.h + q.h) < oy * (p.w + q.w)) { const s = Math.sign(dx || 1) * ox * 0.5; p.vx -= s * pf; q.vx += s * qf; }
        else { const s = Math.sign(dy || 1) * oy * 0.5; p.vy -= s * pf; q.vy += s * qf; }
      } else if (repel && p.home && q.home && p.home !== q.home && !p.fixed && !q.fixed) {
        const l2 = dx * dx + dy * dy || 1, w = -repel * alpha / l2;
        p.vx += dx * w; p.vy += dy * w; q.vx -= dx * w; q.vy -= dy * w;
      }
    });
    for (const body of movers) {
      const r = Math.hypot(body.x / aspect, body.y);
      if (r < keepOut) { const push = (keepOut - r) / (r || 1) * 0.3; body.vx += body.x * push; body.vy += body.y * push; }
      body.x += (body.vx *= 0.55); body.y += (body.vy *= 0.55);
    }
  }
  // 마무리 — 힘이 식은 뒤 남은 겹침을 자리로 바로 푼다(카드가 많이 몰린 묶음은 힘만으로 안 풀렸다 — 400장 실측 358쌍)
  for (let pass = 0; pass < 40; pass++) {
    let moved = false;
    eachPair((p, q) => {
      const dx = q.x - p.x, dy = q.y - p.y;
      const ox = (p.w + q.w) / 2 + gap / 2 - Math.abs(dx), oy = (p.h + q.h) / 2 + gap / 2 - Math.abs(dy);
      if (ox <= 0 || oy <= 0) return;
      moved = true;
      const pf = p.fixed ? 0 : q.fixed ? 1 : 0.5, qf = q.fixed ? 0 : p.fixed ? 1 : 0.5;
      if (ox * (p.h + q.h) < oy * (p.w + q.w)) { const s = Math.sign(dx || 1) * ox; p.x -= s * pf; q.x += s * qf; }
      else { const s = Math.sign(dy || 1) * oy; p.y -= s * pf; q.y += s * qf; }
    });
    if (!moved) break;
  }
  // 그래도 남은 카드(고정된 가운데·점 사이에 끼어 한 축으로만 밀리다 제자리로 오는 것)는 가까운 빈 자리로 옮긴다
  // All moving bodies are cards of the same size. Index each obstacle's expanded
  // rectangle in the cells it covers, then each candidate needs just one lookup.
  // The broad phase includes boundary cells; the original strict test decides hits.
  const grid = new Map<number, Map<number, Body[]>>();
  const cellsOf = (b: Body) => {
    const rx = (b.w + card.w) / 2 + gap / 2, ry = (b.h + card.h) / 2 + gap / 2;
    const ex = Number.EPSILON * Math.max(1, Math.abs(b.x), rx) * 4;
    const ey = Number.EPSILON * Math.max(1, Math.abs(b.y), ry) * 4;
    return [Math.floor((b.x - rx - ex) / cell), Math.floor((b.x + rx + ex) / cell),
      Math.floor((b.y - ry - ey) / cell), Math.floor((b.y + ry + ey) / cell)];
  };
  const indexBody = (b: Body, add: boolean) => {
    const [x0, x1, y0, y1] = cellsOf(b);
    for (let x = x0; x <= x1; x++) {
      let column = grid.get(x);
      if (!column) { column = new Map(); grid.set(x, column); }
      for (let y = y0; y <= y1; y++) {
        let list = column.get(y);
        if (!list) { list = []; column.set(y, list); }
        if (add) list.push(b); else { const i = list.indexOf(b); if (i >= 0) list.splice(i, 1); }
      }
    }
  };
  for (const b of all) indexBody(b, true);
  let blocker: Body | undefined;
  const overlaps = (o: Body, b: Body) => o !== b
    && Math.abs(o.x - b.x) < (o.w + b.w) / 2 + gap / 2 && Math.abs(o.y - b.y) < (o.h + b.h) / 2 + gap / 2;
  const clash = (b: Body) => {
    // Consecutive ring samples often hit the same obstacle. This is only an
    // early true result; successful candidates still check the complete bucket.
    if (blocker && overlaps(blocker, b)) return true;
    const list = grid.get(Math.floor(b.x / cell))?.get(Math.floor(b.y / cell));
    if (list) for (const o of list) if (overlaps(o, b)) { blocker = o; return true; }
    return false;
  };
  const rings: number[][] = [];
  for (const body of movers) {
    if (!clash(body)) continue;
    const x0 = body.x, y0 = body.y, step = (card.h + gap) / 2;
    indexBody(body, false);
    const free = (ring: number, s: number, spots: number) => {
      let offsets = rings[ring];
      if (!offsets) {
        offsets = [];
        for (let i = 0; i < spots; i++) {
          const a = (i / spots) * TAU;
          offsets.push(Math.cos(a) * step * ring * aspect, Math.sin(a) * step * ring);
        }
        rings[ring] = offsets;
      }
      body.x = x0 + offsets[s * 2]; body.y = y0 + offsets[s * 2 + 1];
      return !clash(body);
    };
    for (let ring = 1, found = false; ring < 400 && !found; ring++) {
      for (let s = 0; s < 8 * ring && !found; s++) found = free(ring, s, 8 * ring);
    }
    indexBody(body, true);
  }

  const cards = new Map<string, Point>(cardBodies.map((b) => [b.id, { x: b.x, y: b.y }]));
  const boxes: GraphGroupBox[] = [];
  if (groupBy !== "keyword") {
    for (const anchor of order) {
      const list = (members.get(anchor.id) ?? []).map((c) => byId.get(c.id)!).filter(Boolean);
      if (!list.length) continue;
      const a = bodies.find((b) => b.id === anchor.id)!;
      const items = [a, ...list], pad = 16;
      boxes.push({ anchor: anchor.id,
        x0: Math.min(...items.map((b) => b.x - b.w / 2)) - pad, y0: Math.min(...items.map((b) => b.y - b.h / 2)) - pad,
        x1: Math.max(...items.map((b) => b.x + b.w / 2)) + pad, y1: Math.max(...items.map((b) => b.y + b.h / 2)) + pad });
    }
  }
  return { cards, anchors, boxes, frame: { scale, anchors: refAnchors } };
}
