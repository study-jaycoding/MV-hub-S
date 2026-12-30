// 캔버스 'c' 자동 연결 계획(순수) — SceneBoard.autoConnectSelection 에서 추출(2026-09-09).
//  선택한 카드들 사이에 '말이 되는' 연결을 자동으로 고른다. DOM·상태를 건드리지 않고 (from, to) 쌍만 돌려준다.
//
//  순서(코덱스 1~3차 리뷰 반영):
//   ① 텍스트를 뺀 카드끼리 층 규칙(예전 그대로) — 소스(0) → 생성(1) → 수집기 list/render(2) → view(3) → output(4).
//      한 소스는 가장 가까운 층에만. 양방향 가능한 모호한 쌍만 화면 위치로 방향. 텍스트 리스트는 생성의 프롬프트 쪽이라 리스트 → 생성.
//      리스트를 '혼합/잘못된 입력'으로 만드는 연결은 만들지 않는다(리스트의 실제 판정기 collectListInputs 로 미리 셈).
//   ② 그 계획(기존 연결 + 새 연결)으로 각 리스트가 실제로 무엇을 모으게 되는지 판정한 뒤 텍스트의 방향을 고정한다
//      (Jay 2026-09-09: 화면 위치와 무관). 텍스트 → 생성 · 레퍼런스 → 텍스트 · 레퍼런스/빈 리스트 → 텍스트 · 텍스트 → 텍스트 리스트.
//      생성물·혼합 리스트와 텍스트는 잇지 않는다(텍스트→생성→리스트→텍스트 순환, comfy 혼합 입력 방지). 리스트를 거치는 사슬
//      (레퍼런스→리스트→텍스트, 텍스트→텍스트리스트→생성)이 생기면 직접 연결은 생략한다. 남는 대상(view 등)은 가장 가까운 층에만.
import { canConnect, collectListInputs, resolvePortEdges, selectComfyInput, comfyBound, type ListInputs } from "./sceneEdges";
import type { SceneCard, SceneEdge } from "./scenes";

// comfyAsGeneration: 렌더가 선택에 있으면 comfy 를 생성 카드와 같은 1층으로 — 렌더는 New·comfy 를 함께 모아 배치 실행하는
//  수집기라 둘 다 렌더 입력으로 가야 한다(Jay 2026-09-09). 아니면 comfy 는 0층(가장 가까운 New 의 레퍼런스로, 예전 그대로).
function layerOf(card: SceneCard, comfyAsGeneration = false): number {
  return card.kind === "generation" || (card.kind === "comfy" && comfyAsGeneration)
    ? 1
    : card.kind === "list" || card.kind === "render"
      ? 2
      : card.kind === "view"
        ? 3
        : card.kind === "output"
          ? 4
          : 0;
}

type ListKind = ListInputs["kind"];

export function planAutoConnections(
  selectedCards: SceneCard[],
  cardsById: Map<string, SceneCard>,
  edges: SceneEdge[],
): Array<[string, string]> {
  if (selectedCards.length < 2) return [];

  // 생성 카드만 골랐으면 왼쪽→오른쪽으로 사슬(계보).
  if (selectedCards.every((card) => card.kind === "generation")) {
    const sorted = [...selectedCards].sort((left, right) => left.x - right.x);
    const pairs: Array<[string, string]> = [];
    for (let index = 0; index < sorted.length - 1; index++)
      pairs.push([sorted[index].id, sorted[index + 1].id]);
    return pairs;
  }

  const pairs: Array<[string, string]> = [];
  const seen = new Set<string>();
  // 순환 검사 — 기존 연결 + 지금까지의 계획으로 to 에서 from 에 닿으면 이 연결은 순환(실행 계획이 그 노드를 건너뛴다). 넣지 않는다.
  //  무선(Input→Output) 경로도 실제 소스로 해석한 엣지(resolvePortEdges)로 따라간다 — comfy→Output ⇢ Input→텍스트 같은 고리(코덱스 5차).
  let resolvedForCycle: SceneEdge[] | null = null;
  const reaches = (startId: string, goalId: string): boolean => {
    const next = new Map<string, string[]>();
    const link = (a: string, b: string) => {
      const arr = next.get(a);
      if (arr) arr.push(b);
      else next.set(a, [b]);
    };
    if (!resolvedForCycle) resolvedForCycle = resolvePortEdges(cardsById, edges);
    for (const e of edges) link(e.from, e.to);
    for (const e of resolvedForCycle) link(e.from, e.to);
    for (const [f, t] of pairs) link(f, t);
    const visited = new Set<string>([startId]);
    const stack = [startId];
    while (stack.length) {
      const id = stack.pop() as string;
      if (id === goalId) return true;
      for (const n of next.get(id) || []) if (!visited.has(n)) { visited.add(n); stack.push(n); }
    }
    return false;
  };
  const add = (from: SceneCard, to: SceneCard) => {
    if (to.kind === "comfy" && comfyBound(to.comfyCfg) && selectComfyInput(from, to, cardsById, edges) === undefined) return;
    const key = from.id + ">" + to.id;
    if (seen.has(key)) return;
    if (reaches(to.id, from.id)) return; // 순환 (코덱스 4차)
    // 이 연결로 다른 리스트(대상을 품은 바깥 리스트·렌더를 받는 리스트)가 새로 레퍼런스+생성물로 섞이면 넣지 않는다 — 대상이 리스트든
    //  렌더든, 정방향이든 뒤집은 방향이든 여기 한 곳에서 본다(Codex 독립 리뷰 2·4차, 2026-10-22).
    if (mixesOuterList(from, to)) return;
    seen.add(key);
    pairs.push([from.id, to.id]);
  };
  const has = (from: SceneCard, to: SceneCard) => seen.has(from.id + ">" + to.id);
  const ok = (from: SceneCard, to: SceneCard) => canConnect(from, to, cardsById, edges);

  // 리스트가 '지금 + 계획된 연결(+ 추가 후보)'으로 무엇을 모으게 되는지 — 실제 판정기로 센다(무선 input 도 해석).
  //  계획된 연결은 전부 넣는다 — 이 리스트로 들어오는 것만 넣으면 중첩된 안쪽 리스트로 가는 계획이 빠진다(Codex 독립 리뷰 2026-10-22).
  const inputsWith = (list: SceneCard, extra: SceneEdge[]): ListInputs => {
    const planned = pairs.map(([from, to]) => ({ id: "plan:" + from + ">" + to, from, to }));
    return collectListInputs(list.id, cardsById, resolvePortEdges(cardsById, [...edges, ...planned, ...extra]));
  };
  const kindWith = (list: SceneCard, extra: SceneEdge[]): ListKind => inputsWith(list, extra).kind;
  const currentKindOf = (list: SceneCard): ListKind =>
    collectListInputs(list.id, cardsById, resolvePortEdges(cardsById, edges)).kind;
  // 레퍼런스와 생성물이 섞인 레퍼런스 리스트인가 — 리스트가 둘을 함께 받게 됐다(2026-10-22).
  const mixesRefAndGen = (inputs: ListInputs): boolean =>
    inputs.kind === "reference" && inputs.referenceCardIds.some((id) => cardsById.get(id)?.kind !== "reference");
  const breaksList = (from: SceneCard, list: SceneCard): boolean => {
    // 이 연결을 더하면 리스트가 혼합/잘못된 입력이 되는가(이미 그 상태면 더 나빠지지 않으니 허용).
    const after = inputsWith(list, [{ id: "plan:" + from.id + ">" + list.id, from: from.id, to: list.id }]);
    if (mixesRefAndGen(after)) {
      // 'c' 는 어느 방향이든 레퍼런스+생성물 리스트를 새로 만들지 않는다(섞기는 손으로만 — 생성물 쪽 + 레퍼런스 리스트는 아래에서 리스트
      //  → 생성으로 뒤집힌다). 이미 섞인 리스트에 레퍼런스(카드·레퍼런스 리스트)를 더하는 것만 된다. '연결 전'도 계획된 연결까지 센다.
      const fromIsReference = from.kind === "reference" || (from.kind === "list" && kindWith(from, []) === "reference");
      return !(fromIsReference && mixesRefAndGen(inputsWith(list, [])));
    }
    if (after.kind !== "mixed" && after.kind !== "invalid") return false;
    return kindWith(list, []) !== after.kind;
  };
  // 이 연결로 대상이 아닌 리스트(이미 있는 중첩의 바깥 리스트, 렌더를 받는 리스트)가 새로 레퍼런스+생성물로 섞이는가
  //  (빈 리스트 I → 바깥 O(레퍼런스) 에서 생성 → I 가 O 를 섞었다, Codex 독립 재리뷰 2026-10-22). 대상 리스트는 breaksList 가 본다.
  const mixesOuterList = (from: SceneCard, to: SceneCard): boolean => {
    const extra = [{ id: "plan:" + from.id + ">" + to.id, from: from.id, to: to.id }];
    for (const outer of cardsById.values())
      if (outer.kind === "list" && outer.id !== to.id && mixesRefAndGen(inputsWith(outer, extra)) && !mixesRefAndGen(inputsWith(outer, [])))
        return true;
    return false;
  };

  // KT 는 따로 잇는다 — 나머지 카드의 계획은 KT 를 안 고른 것과 똑같다. 재료(Model·Reference·Text·SET)뿐이면 KT 로만 보낸다.
  const kts = selectedCards.filter((card) => card.kind === "kt");
  if (kts.length) {
    const rest = selectedCards.filter((card) => card.kind !== "kt");
    const planned = rest.every(card => ["model", "reference", "text", "set"].includes(card.kind)
      || (card.kind === "list" && currentKindOf(card) === "set")) ? [] : planAutoConnections(rest, cardsById, edges);
    const graph = [...edges, ...planned.map(([from, to]) => ({ id: "plan:" + from + ">" + to, from, to }))];
    pairs.push(...planned);
    const addToKt = () => {
      const links = [...edges.map((edge) => [edge.from, edge.to]), ...pairs];
      const toKt = kts.flatMap((kt) => {
        const sources = [...rest, ...links.filter(([, to]) => to === kt.id).map(([from]) => cardsById.get(from))];
        const media = new Set((sources.some(card => card?.kind === "model") ? sources : []).filter(card => card && (card.kind === "reference" || card.kind === "generation" || card.kind === "kt"
          || (card.kind === "list" && ["reference", "generation"].includes(currentKindOf(card))))).map(card => card!.id));
        return rest.filter((card) => canConnect(card, kt, cardsById, graph) && !(card.kind === "text" && links.some(([from, to]) => to === card.id && !media.has(from))))
          .map((card): [string, string] => [card.id, kt.id]);
      });
      for (const [from, to] of toKt) add(cardsById.get(from)!, cardsById.get(to)!);
    };
    addToKt();
    // 결과를 Text 에 잇는 것은 New 처럼 손으로만
    for (const source of kts) for (const target of selectedCards)
      if (target.kind !== "text" && ok(source, target) && (target.kind !== "kt" || source.x < target.x)) add(source, target);
    addToKt(); // 왼쪽 KT 의 결과가 이어진 Text 는 KT 끼리 이은 뒤에야 재료로 보인다
    return pairs;
  }

  const texts = selectedCards.filter((card) => card.kind === "text");
  const others = selectedCards.filter((card) => card.kind !== "text");
  const lists = others.filter((card) => card.kind === "list");
  const hasRender = others.some((card) => card.kind === "render");
  const layer = (card: SceneCard) => layerOf(card, hasRender);

  for (const source of others.filter(card => card.kind === "set"))
    for (const target of others.filter(card => card.kind === "comfy")) add(source, target);

  // ① 텍스트를 뺀 카드끼리 층 규칙.
  for (const source of others) {
    const candidates = others.filter((target) => layer(target) > layer(source) && ok(source, target));
    if (!candidates.length) continue;
    const minimumLayer = Math.min(...candidates.map(layer));
    for (const target of candidates) {
      if (layer(target) !== minimumLayer) continue;
      let from = source;
      let to = target;
      if (source.kind === "generation" && target.kind === "list" && ["text", "set"].includes(currentKindOf(target))) {
        // 텍스트 리스트는 생성의 프롬프트 쪽 — 위치와 무관하게 리스트 → 생성.
        from = target;
        to = source;
      } else if (ok(target, source) && target.x < source.x) {
        from = target;
        to = source;
      }
      if (to.kind === "list" && breaksList(from, to)) {
        // 이 방향은 리스트를 혼합/잘못된 입력으로 만든다 — 반대 방향이 유효하면(레퍼런스 리스트 → 생성) 그쪽으로, 아니면 잇지 않는다.
        if (ok(to, from) && !(from.kind === "list" && breaksList(to, from))) add(to, from);
        continue;
      }
      add(from, to); // 바깥 리스트가 새로 섞이는 연결은 add 가 거른다 — 위 반대 방향(리스트 → 생성)은 어느 리스트의 입력도 바꾸지 않는다
    }
  }

  // ② 이 계획으로 각 리스트가 무엇을 모으게 되는지(확정) → 텍스트 방향.
  const plannedKind = new Map(lists.map((list) => [list.id, kindWith(list, [])] as const));

  for (const text of texts) {
    const handled = new Set<string>();
    // 리스트부터 — 생성·레퍼런스의 '리스트를 거치는 사슬' 판정이 이 결과를 본다.
    for (const list of lists) {
      const kind = plannedKind.get(list.id);
      if (kind === "text") add(text, list);
      else if ((kind === "reference" || kind === "empty") && ok(list, text)) add(list, text);
      // 생성물·혼합·무효 리스트: 텍스트와 잇지 않는다.
      handled.add(list.id);
    }
    for (const other of others) {
      if (handled.has(other.id)) continue;
      if (other.kind === "generation" || (other.kind === "comfy" && layer(other) > 0)) {
        // 텍스트 → 텍스트 리스트 → 생성/comfy 사슬이 있으면 직접 연결 생략(프롬프트 중복 방지, 코덱스 4차).
        //  comfy 는 렌더가 있어 1층일 때만 텍스트가 직접 붙는다(렌더 없으면 예전처럼 안 붙는다).
        const viaTextList = lists.some((list) => has(text, list) && has(list, other));
        if (!viaTextList && ok(text, other)) add(text, other);
        handled.add(other.id);
      } else if (other.kind === "reference") {
        // 레퍼런스 → 리스트 → 텍스트 사슬이 있으면 직접 연결 생략.
        const viaList = lists.some((list) => has(other, list) && has(list, text));
        if (!viaList && ok(other, text)) add(other, text);
        handled.add(other.id);
      }
    }
    // 나머지(view·output 등)는 가장 가까운 층에만 — 생성이 있으면 생성까지(위에서 처리)라 더 잇지 않는다.
    const candidates = others.filter((target) => layer(target) > 0 && ok(text, target));
    if (!candidates.length) continue;
    const minimumLayer = Math.min(...candidates.map(layer));
    for (const target of candidates)
      if (layer(target) === minimumLayer && !handled.has(target.id)) add(text, target);
  }
  return pairs;
}
