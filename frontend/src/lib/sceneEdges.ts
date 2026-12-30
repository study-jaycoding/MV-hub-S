import { hubHasFeature, KT_RESULT_FEATURE, KT_SET_FEATURE } from "./hubFeatures";
import { comfyNodeBindings } from "./comfyWorkflow";
// SceneBoard 의 '순수 엣지 기하/그래프 계산'을 컴포넌트에서 추출(렌더마다 인라인으로 돌던 것).
//  · DOM/이벤트/상태를 건드리지 않는 순수 함수만 모은다 — 측정 크기는 호출자가 넘긴다.
//  · 등가성 보존이 목적이라 원본의 반복/큐 순서·판정 로직을 그대로 옮긴다.
import { comfyRoleBindings, comfyInputNodesError, comfyInputNodeKey, comfyInputNodeName, comfyInputNodeNamed, comfyDisplayInputNodes } from "./comfyWorkflow";
import { ownEntry } from "./ownEntry";
import { comfyCutKeys, comfyRunContent, comfyCutGraph, comfyMediaInput, comfyPromptKeys, comfyFileValues, comfyDisplayOrder, comfyInactiveSources, comfyMetadataFor, comfyMetadataRevision, comfyMetadataScope, resolveComfyInputs, parseComfyWorkflow, type ComfyMetadata } from "./comfyWorkflow";
import { refMediaType } from "./sceneMedia";
import {
  variantIds,
  shownVariantIds,
  type SceneCard,
  type SceneCardKind,
  type SceneEdge,
  type SceneEdgeRole,
  type SceneModelCfg,
  type SceneRef,
  type SceneComfyCfg,
} from "./scenes";

type IncomingEdgeIndex = ReadonlyMap<string, readonly SceneEdge[]>;

// 같은 그래프를 여러 번 판정할 때 `edges.filter(e => e.to === id)` 전체 순회를 되풀이하지 않도록
// 타깃 카드별 들어오는 엣지를 한 번만 묶는다. 원본 순서를 유지해 order 동률의 기존 결과도 보존한다.
function buildIncomingEdgeIndex(edges: SceneEdge[]): Map<string, SceneEdge[]> {
  const incoming = new Map<string, SceneEdge[]>();
  for (const edge of edges) {
    const found = incoming.get(edge.to);
    if (found) found.push(edge);
    else incoming.set(edge.to, [edge]);
  }
  return incoming;
}

function incomingEdgesOf(
  targetId: string,
  edges: SceneEdge[],
  incomingByTarget?: IncomingEdgeIndex,
): readonly SceneEdge[] {
  return incomingByTarget ? incomingByTarget.get(targetId) ?? [] : edges.filter((e) => e.to === targetId);
}

// 연결 허용 규칙 — to 노드 종류별로 받을 수 있는 소스만. 말이 안 되는 연결(text→view 등)을 막는다.
//  · generation: 모델/텍스트/레퍼런스/생성/리스트 입력 허용(view 제외)
//  · list: 생성/텍스트만(동종 수집)  · view: 생성/리스트만(미디어)  · text/model/reference/view: 입력 없음
//  · output: 출력 포트가 있는 소스 하나에 붙음(view/output/input 제외)  · input: 입력 포트 없음
//  · 소스가 input 이면 그것이 가리키는 '실제 소스'의 종류로 검증한다(무선 연결). 컨텍스트(cardsById/edges) 필요.
export function canConnect(
  from: SceneCard,
  to: SceneCard,
  cardsById?: Map<string, SceneCard>,
  edges?: SceneEdge[],
): boolean {
  if (from.id === to.id) return false;
  if (from.kind === "page" || to.kind === "page") return false;
  if (from.kind === "kt") return hubHasFeature(KT_RESULT_FEATURE) && !!(from.genId || from.genIds?.length) && ["kt", "generation", "comfy", "list", "text"].includes(to.kind);
  if (to.kind === "kt") {
    if (from.kind === "model" || from.kind === "reference" || from.kind === "text") return true;
    if (from.kind === "generation") return !!(from.genId || from.genIds?.length);
    if (from.kind === "set") return hubHasFeature(KT_SET_FEATURE);
    if (from.kind !== "list" || !cardsById || !edges) return false;
    const kind = collectListInputs(from.id, cardsById, resolvePortEdges(cardsById, edges)).kind;
    return kind === "set" ? hubHasFeature(KT_SET_FEATURE) : kind === "reference" || kind === "generation";
  }
  if (from.kind === "stroke" || to.kind === "stroke" || from.kind === "table" || to.kind === "table") return false;
  if (from.kind === "head" || to.kind === "head" || from.kind === "memo" || to.kind === "memo") return false; // 제목·메모는 연결하지 않는 글이다.
  // Set은 프롬프트를 대체하는 텍스트가 아니라 생성 목적지/태그 메타데이터다.
  // 생성 목적지를 받는 카드에만 직접 연결한다.
  if (from.kind === "set") return to.kind === "generation" || to.kind === "comfy" || to.kind === "list";
  if (from.kind === "output") return false; // output 은 출력 포트가 없다 — 소스가 될 수 없음
  if (from.kind === "render")
    // render 안 생성물을 View 재생 · 생성카드 레퍼런스 · 리스트로 다시 수집(중첩).
    return to.kind === "view" || to.kind === "generation" || to.kind === "list";
  // input 을 소스로 놓으면 실제 소스로 해석해 그 종류로 검증(input 자체는 어디에도 못 풂 → 컨텍스트 없으면 불가)
  if (from.kind === "input") {
    if (!cardsById || !edges) return false;
    const realId = resolveInputSourceId(from.id, cardsById, edges);
    const real = realId ? cardsById.get(realId) : undefined;
    // 출력을 아직 못 푸는 INPUT 은 생성 카드에만 미리 이어 둘 수 있다(놓은 칸을 선에 기억 — Jay 2026-10-29).
    //  출력을 고르기 전엔 resolvePortEdges 가 이 선을 빼므로 아무것도 전하지 않는다.
    if (!real) return to.kind === "generation";
    return canConnect(real, to, cardsById, edges);
  }
  if (from.kind === "list" && cardsById && edges) {
    const kind = collectListInputs(from.id, cardsById, resolvePortEdges(cardsById, edges)).kind;
    if (kind === "set") return ["generation", "comfy", "list", "output"].includes(to.kind);
  }
  // 여기 오면 from 은 output/input 이 아니다(위에서 처리) — output 은 출력 포트 있는 소스만(view 제외).
  if (to.kind === "output") return from.kind !== "view";
  if (to.kind === "input") return false;
  switch (to.kind) {
    case "generation":
      return from.kind !== "view";
    case "list":
      // comfy 출력물(이미지·영상=generation 류, 텍스트=text 류)도 리스트 항목이 될 수 있다.
      // 다른 list 도 소스로 받아 중첩 수집(내부 생성물을 펼쳐 사용) — 순환은 collectListInputs 가 차단.
      //  (render→list 는 위 render 분기에서 이미 허용됨.)
      return (
        from.kind === "generation" || from.kind === "text" ||
        from.kind === "reference" || from.kind === "comfy" ||
        from.kind === "list"
      );
    case "view":
      return (
        from.kind === "generation" || from.kind === "list" || from.kind === "text" ||
        from.kind === "comfy" // comfy 출력물(이미지·영상)도 미리보기 가능
      );
    case "render":
      // 렌더(배치)는 생성 카드 + comfy 노드를 모은다 — 실행 시 comfy 먼저, 그 하류 생성 순차 실행.
      return from.kind === "generation" || from.kind === "comfy";
    case "text":
      // 텍스트 노드는 레퍼런스 입력을 받는다(레퍼런스 카드·생성물을 @레퍼런스로). 리스트로 묶은
      // 레퍼런스/생성물도 연결 허용 — 텍스트 노드가 리스트를 펼쳐 @image1/@image2… 로 매핑한다.
      // comfy(프롬프트 생성 등)의 출력도 텍스트로 전달 가능(Phase 2 체인).
      return (
        from.kind === "reference" || from.kind === "generation" || from.kind === "list" ||
        from.kind === "comfy"
      );
    case "comfy":
      // comfy 노드는 레퍼런스/생성물/텍스트/리스트/다른 comfy 를 입력으로 받는다(이미지 수정·후처리·프롬프트 체인).
      // list = 이미지·영상 묶음(순서대로 타입별 슬롯에 자동 주입).
      return (
        from.kind === "reference" || from.kind === "generation" || from.kind === "text" ||
        from.kind === "list" || from.kind === "comfy"
      );
    default:
      return false;
  }
}

// input 노드가 가리키는 '실제 소스 카드 id' 로 해석(무선 연결) — input→output→(output 에 물린 소스).
// 소스가 또 input 이면 계속 따라가되, 사이클/재방문은 unresolved(null)로 끊는다. input 이 아니면 그대로 반환.
function resolveInputSourceIdIndexed(
  cardId: string,
  cardsById: Map<string, SceneCard>,
  edges: SceneEdge[],
  seen: Set<string>,
  incomingByTarget?: IncomingEdgeIndex,
): string | null {
  const card = cardsById.get(cardId);
  if (!card) return null;
  if (card.kind !== "input") return cardId; // 이미 실제 소스
  if (seen.has(cardId)) return null; // 사이클 차단
  seen.add(cardId);
  const outId = card.channel;
  if (!outId) return null; // 채널 미선택
  const out = cardsById.get(outId);
  if (!out || out.kind !== "output") return null; // 선택한 output 이 사라짐/무효
  // output 에 물린 소스(들) 중 대표 1개: order → y → x 순.
  const ins = incomingEdgesOf(outId, edges, incomingByTarget)
    .map((e) => ({ e, c: cardsById.get(e.from) }))
    .filter((x): x is { e: SceneEdge; c: SceneCard } => !!x.c);
  if (!ins.length) return null; // output 에 아직 소스가 안 붙음
  const primary = sortByOrder(ins)[0].c.id;
  return resolveInputSourceIdIndexed(primary, cardsById, edges, seen, incomingByTarget);
}

export function resolveInputSourceId(
  cardId: string,
  cardsById: Map<string, SceneCard>,
  edges: SceneEdge[],
  seen: Set<string> = new Set(),
): string | null {
  return resolveInputSourceIdIndexed(cardId, cardsById, edges, seen);
}

// 수집기(collect*)에 넘길 '해석된 엣지' — from 이 input 이면 실제 소스 id 로 치환, 못 풀면 그 엣지는 뺀다.
// (from,to) 중복은 제거해 같은 소스가 두 번 잡히는 것(모델 2개로 오판 등)을 막는다. order/role 등은 보존.
export function resolvePortEdges(
  cardsById: Map<string, SceneCard>,
  edges: SceneEdge[],
  validateComfy = true, // 영속 지문은 저장된 무효 선도 메타와 무관하게 보존한다.
  metadataFor = comfyMetadataFor,
): SceneEdge[] {
  const out: SceneEdge[] = [];
  const seenPair = new Set<string>();
  // input 해석은 엣지마다 output 의 입력들을 찾는다 — 인덱스를 한 번만 만들어 전체 edges 재순회를 없앤다
  // (인덱스는 원본 순서를 유지하므로 대표 소스 선정 결과도 그대로).
  const incomingByTarget = buildIncomingEdgeIndex(edges);
  for (const e of edges) {
    const from = cardsById.get(e.from);
    let realFrom = e.from;
    if (from?.kind === "input") {
      const r = resolveInputSourceIdIndexed(e.from, cardsById, edges, new Set(), incomingByTarget);
      if (!r) continue; // 못 푼 input 엣지는 수집에서 제외
      realFrom = r;
      const target = cardsById.get(e.to), source = cardsById.get(realFrom);
      if (validateComfy && target?.kind === "comfy" && comfyBound(target.comfyCfg)) {
        const port = comfyInputPorts(target.comfyCfg, metadataFor(target.comfyCfg?.content)).find(item => item.key === (e.comfyInput ?? ""));
        if (!port || !source || !comfyPortAcceptsSource(port, source, target, cardsById, edges)) continue;
      }
    }
    const key = sceneEdgeKey({ ...e, from: realFrom });
    if (seenPair.has(key)) continue;
    seenPair.add(key);
    out.push(realFrom === e.from ? e : { ...e, from: realFrom });
  }
  return out;
}

// list 노드로 들어온 입력을 수집·판정(순수). list 는 '동종 수집기' — 생성카드만 들어오면 generation,
// text 만 들어오면 그 텍스트를 order/연결 순으로 합친다. 레퍼런스(+ 생성물)는 reference. 텍스트가 섞이거나
// model 등이 섞이면 사용 불가로 표시.
export interface ListInputs {
  kind: "empty" | "generation" | "text" | "reference" | "set" | "mixed" | "invalid";
  setCardIds: string[];
  sourceIds: string[]; // 정렬된 직접 입력 소스 카드 id(행 표시·순서 변경 기준)
  generationCardIds: string[]; // generation 수집일 때 그 카드들
  // reference 수집일 때 레퍼런스를 내는 카드들(중첩 list 까지 펼침) — 레퍼런스 카드, 섞였으면 생성 카드·생성 Comfy 도.
  //  카드의 kind 로 해석한다: reference = 그 refs, 그 밖 = 생성물 리스트와 같은 결과물(2026-10-22).
  referenceCardIds: string[];
  text: string; // text 수집일 때 합친 텍스트
  // 생성물·혼합 리스트에서 ▼ 개별로 펼친 생성 카드 → 넘길 결과 차례(손 순서 반영·눈 끈 것 뺌). 이 리스트가 고른 것 + 중첩 리스트가 고른 것.
  //  없으면 모두 대표 하나
  splitResults?: Record<string, string[]>;
}

/** ▼ 개별로 펼친 생성 카드의 결과 차례 — 이 리스트에서 손으로 바꾼 순서(listResultOrder) 먼저, 그 밖(새 결과)은 원래 순서로 뒤에. */
export function listResultIds(list: SceneCard | undefined, gc: SceneCard, all = variantIds(gc)): string[] {
  const order = (list?.listResultOrder || []).filter((id) => all.includes(id));
  return [...order, ...all.filter((id) => !order.includes(id))];
}

/** 목록의 대표가 사라져도 저장된 선택은 유지하고, 살아 있는 첫 결과를 표시한다. */
export function listRepresentative(card: SceneCard, ids: readonly string[]): string | undefined {
  return card.genId && ids.includes(card.genId) ? card.genId : ids[0];
}

/** 개별·혼합 리스트의 실제 전달 순서. 숨기기 전 두 개 이상일 때만 개별 설정을 적용한다. */
export function listGenItems(li: ListInputs, cardsById: Map<string, SceneCard>, genData?: Record<string, { deleted?: boolean }>,
  isGone?: (id: string) => boolean, useComfyOutput?: (card: SceneCard) => boolean): SceneCard[] {
  const sources = li.kind === "reference" ? li.referenceCardIds : li.generationCardIds;
  return sources.flatMap(id => {
    const card = cardsById.get(id);
    if (!card) return [];
    if (card.kind !== "generation" && card.kind !== "comfy" && card.kind !== "kt") return [card];
    if (card.kind === "comfy" && useComfyOutput?.(card)) return [card];
    // 아직 결과가 없는 카드는 Comfy가 빈 입력을 감지하도록 자리를 남긴다.
    if (!card.genId && !card.genIds?.some(Boolean)) return [card];
    const ids = shownVariantIds(card, genData ?? {}, isGone);
    const split = ids.length > 1 && li.splitResults ? ownEntry(li.splitResults, id) : undefined;
    if (split) {
      const available = new Set(ids);
      return split.filter(gid => available.has(gid)).map(genId => ({ ...card, genId }));
    }
    const genId = listRepresentative(card, ids);
    return genId ? [genId === card.genId ? card : { ...card, genId }] : [];
  });
}

// 혼합 리스트의 카드는 한 칸씩 정렬한다. 칸의 표지는 실제 전달되는 첫 결과다.
export function listPreviewIds(items: readonly SceneCard[]): Map<string, string> {
  const previews = new Map<string, string>();
  for (const item of items) {
    if (item.kind === "reference" || previews.has(item.id)) continue;
    const gid = item.genId || item.genIds?.find(Boolean);
    if (gid) previews.set(item.id, gid);
  }
  return previews;
}

// 입력 소스 정렬: edge.order 우선 → 소스 y → 소스 x → 기존 순서.
function sortByOrder(items: { e: SceneEdge; c: SceneCard }[]): { e: SceneEdge; c: SceneCard }[] {
  return items
    .map((x, i) => ({ ...x, i }))
    .sort((a, b) => {
      const oa = a.e.order;
      const ob = b.e.order;
      if (oa != null && ob != null && oa !== ob) return oa - ob;
      if (oa != null && ob == null) return -1;
      if (oa == null && ob != null) return 1;
      if (a.c.y !== b.c.y) return a.c.y - b.c.y;
      if (a.c.x !== b.c.x) return a.c.x - b.c.x;
      return a.i - b.i;
    });
}

// Position-dependent input order, including wireless source candidates; not absolute coordinates.
export function edgeSourceOrderKey(cards: ReadonlyMap<string, SceneCard>, edges: readonly SceneEdge[]): string {
  const incoming = new Map<string, string[]>();
  for (const edge of edges) {
    const ids = incoming.get(edge.to);
    if (ids) ids.push(edge.from); else incoming.set(edge.to, [edge.from]);
  }
  const expand = (id: string, ids: Set<string>) => {
    if (ids.has(id)) return;
    ids.add(id);
    const card = cards.get(id);
    if (card?.kind === "input" && card.channel && cards.get(card.channel)?.kind === "output")
      for (const source of incoming.get(card.channel) ?? []) expand(source, ids);
  };
  return JSON.stringify([...incoming.entries()].filter(([, ids]) => ids.length > 1).map(([target, sources]) => {
    const ids = new Set<string>();
    for (const source of sources) expand(source, ids);
    return [target, [...ids].filter(id => cards.has(id)).sort((a, b) => cards.get(a)!.y - cards.get(b)!.y || cards.get(a)!.x - cards.get(b)!.x)];
  }));
}

// 수집기(list·render) 전용 정렬: edge.order 우선 → 없으면 '연결한 순서'(엣지 배열 순서 = 연결 시각순).
//  카드 위치(y·x)는 보지 않는다 — 카드를 옮겨도 리스트 순서가 바뀌지 않게(Jay 2026-09-09: 연결한 순서로 보이고,
//  리스트 안에서 바꾼 순서는 그대로 유지). 수동 순서(edge.order)는 그대로 우선이고 그 뒤 새 연결은 뒤에 붙는다.
function sortByConnectionOrder(items: { e: SceneEdge; c: SceneCard }[]): { e: SceneEdge; c: SceneCard }[] {
  return items
    .map((x, i) => ({ ...x, i }))
    .sort((a, b) => {
      const oa = a.e.order;
      const ob = b.e.order;
      if (oa != null && ob != null && oa !== ob) return oa - ob;
      if (oa != null && ob == null) return -1;
      if (oa == null && ob != null) return 1;
      return a.i - b.i;
    });
}

// 생성카드로 들어오는 ref 레인 입력 엣지를 'card.refs 순서'로 정렬하기 위한 순서 인덱스(edgeId → index).
//  · card.refs 는 @image 번호·프롬프트·생성 순서의 단일 권위다. 연결선 fan-in 도 이걸 따라야 프롬프트에서
//    순서를 바꾸면 캔버스 연결선 순서도 같이 바뀐다(직접 연결·리스트 경유 모두). 표시만 맞추고 데이터는 안 건드림.
//  · 매핑: 레퍼런스 소스 → 그 카드가 제공한 ref 의 card.refs 내 최소 인덱스,
//          레퍼런스 리스트 소스 → 리스트 멤버들이 제공한 ref 의 최소 인덱스,
//          생성물(gen-as-ref) 소스 → source_gen_id 가 일치하는 ref 의 최소 인덱스.
//  · 못 매핑하면(comfy 등) 해당 엣지는 맵에 안 넣는다 → 호출부가 Infinity 로 취급해 뒤로, 동률은 소스 y 로 tie-break.
export function refLaneOrderIndex(
  targetGenId: string,
  cardsById: Map<string, SceneCard>,
  edges: SceneEdge[],
): Map<string, number> {
  const out = new Map<string, number>();
  const target = cardsById.get(targetGenId);
  const refs = target?.refs || [];
  if (!refs.length) return out;
  const keyOf = (r: { file_path?: string; source_gen_id?: string | null }) =>
    (r.file_path || "") + "#" + (r.source_gen_id || "");
  // card.refs 각 항목의 '최초 등장 인덱스'를 key / source_gen_id 로 조회 가능하게 미리 만든다.
  const idxByKey = new Map<string, number>();
  const idxBySrcGen = new Map<string, number>();
  refs.forEach((r, i) => {
    const k = keyOf(r);
    if (!idxByKey.has(k)) idxByKey.set(k, i);
    if (r.source_gen_id && !idxBySrcGen.has(r.source_gen_id)) idxBySrcGen.set(r.source_gen_id, i);
  });
  const minKeyIdx = (rs: SceneRef[] | undefined): number => {
    let min = Infinity;
    for (const r of rs || []) {
      const i = idxByKey.get(keyOf(r));
      if (i != null && i < min) min = i;
    }
    return min;
  };
  const minGenIdx = (c: SceneCard): number => {
    let min = Infinity;
    for (const gid of variantIds(c)) {
      const i = idxBySrcGen.get(gid);
      if (i != null && i < min) min = i;
    }
    return min;
  };
  for (const e of edges) {
    if (e.to !== targetGenId) continue;
    const src = cardsById.get(e.from);
    if (!src) continue;
    let idx = Infinity;
    if (src.kind === "reference") idx = minKeyIdx(src.refs);
    else if (src.kind === "list") {
      const li = collectListInputs(src.id, cardsById, edges);
      if (li.kind === "reference")
        for (const cid of li.referenceCardIds) {
          const item = cardsById.get(cid);
          // 섞인 리스트의 생성물 항목은 그 결과물(source_gen_id)로 찾는다 — 그 카드의 refs 는 그 카드의 입력이다
          if (item) idx = Math.min(idx, item.kind === "reference" ? minKeyIdx(item.refs) : minGenIdx(item));
        }
    } else if (src.kind === "generation" || src.kind === "kt") {
      idx = minGenIdx(src);
    }
    if (Number.isFinite(idx)) out.set(e.id, idx);
  }
  return out;
}

// comfy 실행 1회의 출력셋(카드 저장분과 같은 모양). 배치 병렬 실행에선 각 실행 결과를 카드에 안 쓰고
// 이 배열로 들고 다니며(overlay), 인덱스별로 짝지어 생성에 주입한다.
export type ComfyOutput = { kind: "image" | "video" | "text"; url?: string; text?: string };
// { comfyCardId: 그 실행의 출력셋 } — 배치 복사본 하나(=한 짝)의 comfy 결과 오버레이.
export type ComfyOutputsById = Record<string, ComfyOutput[]>;
// 배치 병렬·짝 실행의 1묶음 — 카드 1개를 그 comfy 실행 결과(overlay)와 짝지어 1장 생성한다.
//  batchIndex = 몇 번째 복사본인지(0..N-1). SceneBoard 오케스트레이터가 만들어 App.generateCardRuns 로 넘긴다.
export type SceneGenerationRun = { batchIndex: number; cardId: string; comfyOutputsById: ComfyOutputsById; refSlots?: GenerationRefSlot[] };
// 누른 순간의 참조 자리 — comfyId 가 있으면 그 Comfy 의 이번 결과로 갈아 끼울 자리(sceneGenerationInputs).
export type GenerationRefSlot = { ref: SceneRef; comfyId?: string };

// 출력셋 → 텍스트/미디어 추출(순수). 카드/오버레이 어느 쪽 출력이든 같은 규칙으로 뽑는다.
export function comfyOutputTextsFrom(outputs: ComfyOutput[]): string[] {
  return outputs.filter((o) => o.kind === "text" && (o.text || "").trim()).map((o) => o.text as string);
}
export function comfyOutputMediaFrom(outputs: ComfyOutput[]): { url: string; kind: "image" | "video" }[] {
  return outputs
    .filter((o) => (o.kind === "image" || o.kind === "video") && o.url)
    .map((o) => ({ url: o.url as string, kind: o.kind as "image" | "video" }));
}

// 이 comfy 카드의 '읽을 출력셋' 결정.
//  · overlay 가 주어지면(배치·짝 실행) overlay[cardId] 만 쓴다 — 없으면 빈 배열(★카드 슬롯 fallback 금지:
//    실패/누락한 복사본이 예전 카드 출력으로 잘못 생성되는 stale 버그를 막는다).
//  · overlay 가 없으면(표시·비배치 경로) 카드 저장분(comfyCfg.outputs)을 쓴다.
function outputsOf(card: SceneCard, overlay?: ComfyOutputsById): ComfyOutput[] {
  if (overlay) return overlay[card.id] || [];
  return card.comfyCfg?.outputs || [];
}

// comfy 노드의 텍스트 출력(kind==="text") — 다른 노드에 텍스트로 전달하는 원천. overlay 우선.
export function comfyOutputTexts(card: SceneCard, overlay?: ComfyOutputsById): string[] {
  return comfyOutputTextsFrom(outputsOf(card, overlay));
}

// comfy 노드의 미디어 출력(image/video) — 다른 노드에 미디어로 전달하는 원천. overlay 우선.
export function comfyOutputMedia(
  card: SceneCard,
  overlay?: ComfyOutputsById,
): { url: string; kind: "image" | "video" }[] {
  return comfyOutputMediaFrom(outputsOf(card, overlay));
}

/** Text·New 에 직접 이은 Comfy 가 생성 카드처럼 내놓는 저장된 결과. 글 전용 워크플로거나 저장이 덜 된 실행이면 빈 목록. */
export function comfyResultCards(card: SceneCard): SceneCard[] {
  const declared = comfyDeclaredKinds(card.comfyCfg?.content);
  const genId = card.genId || variantIds(card).slice(-1)[0]; // 대표 — ComfyCard 와 같은 규칙
  if (!genId || (declared.text && !declared.media)) return [];
  const latest = (card.comfyCfg?.outputs || []).filter((o) => o.kind !== "text").map((o) => o.saved_generation_id);
  if (latest.some((id) => !id)) return [];
  const own = variantIds(card);
  // 대표가 최신 실행의 것이면 그 실행 결과 전부(카드에서 뺀 것은 제외), 옛 결과를 골랐으면 그 하나
  return (latest.includes(genId) ? [...new Set(latest as string[])].filter((id) => own.includes(id)) : [genId]).map((id) => ({ ...card, genId: id }));
}

/** Text·New 로 들어가는 글 — 그림·영상을 낸 Comfy 는 실제 글 출력만 준다(입력 프롬프트로 대신하지 않는다). */
export function linkedTextOf(
  cardId: string,
  cardsById: Map<string, SceneCard>,
  edges: SceneEdge[],
  seen: Set<string> = new Set(),
  overlay?: ComfyOutputsById,
): string {
  const card = cardsById.get(cardId);
  if (card?.kind === "comfy") {
    const declared = comfyDeclaredKinds(card.comfyCfg?.content);
    if ((declared.media || !declared.text) && (variantIds(card).length > 0 || comfyOutputMedia(card, overlay).length > 0))
      return comfyOutputTexts(card, overlay).join("\n");
  }
  return effectiveTextOf(cardId, cardsById, edges, seen, overlay);
}

// View 직접 연결이 읽는 출력. url 없이 저장된 출력(주소를 남기기 전 dev 가 저장한 것)은 생성물 자료로 풀고, 자료가 없으면 건너뛴다.
export function comfyViewMedia(
  card: SceneCard,
  filePathOf: (generationId: string) => string | undefined,
): { url: string; kind: "image" | "video" }[] {
  return (card.comfyCfg?.outputs || []).flatMap((output) => {
    if (output.kind !== "image" && output.kind !== "video") return [];
    const url = output.url || (output.saved_generation_id ? filePathOf(output.saved_generation_id) : undefined);
    return url ? [{ url, kind: output.kind }] : [];
  });
}

// 워크플로우가 '선언한' 출력 종류 — 저장(Save/Show) 노드의 class_type 으로 판정한다.
//  · 실행 전에도, 그리고 이전 워크플로우의 stale 런타임 출력에 속지 않고 정확히 판단하기 위함.
//  · SaveImage/SaveVideo/VideoCombine/SaveAnimated… → media, SaveText/ShowText → text.
//  · 파싱 불가/없으면 { media:false, text:false } (호출부가 런타임 출력으로 폴백).
// 워크플로 content(JSON 문자열)에서 여러 호출부가 함께 쓰는 사실을 한 번에 계산한다. class 맵만
// 캐시하던 이전 구현은 comfyGenMeta 가 같은 원문을 다시 JSON.parse 했고, 출력 종류도 렌더마다
// Object.values 를 순회했다. LRU 32개로 원문·파싱 객체의 메모리 상한도 둔다.
interface WorkflowFacts {
  workflow: Record<string, unknown> | null;
  classByNode: Record<string, string>;
  declaredKinds: { media: boolean; text: boolean };
}

const EMPTY_WORKFLOW_FACTS: WorkflowFacts = {
  workflow: null,
  classByNode: {},
  declaredKinds: { media: false, text: false },
};
const WORKFLOW_CACHE_LIMIT = 32;
const _workflowFactsCache = new Map<string, WorkflowFacts>();
const MEDIA_OUTPUT_NODE_RE = /saveimage|savevideo|videocombine|saveanimated|savewebm|savegif/i;
const TEXT_OUTPUT_NODE_RE = /savetext|showtext/i;

function workflowFactsOf(content: string | undefined): WorkflowFacts {
  if (!content) return EMPTY_WORKFLOW_FACTS;
  const cached = _workflowFactsCache.get(content);
  if (cached) {
    // 최근 사용 항목을 뒤로 보내 오래 안 쓴 워크플로부터 제거한다.
    _workflowFactsCache.delete(content);
    _workflowFactsCache.set(content, cached);
    return cached;
  }

  let workflow: Record<string, unknown> | null = null;
  const classByNode: Record<string, string> = {};
  let media = false;
  let text = false;
  try {
    const parsed = JSON.parse(content) as unknown;
    if (parsed && typeof parsed === "object") {
      workflow = parsed as Record<string, unknown>;
      for (const [nodeId, node] of Object.entries(workflow)) {
        const classType = (node as { class_type?: unknown } | null)?.class_type;
        if (typeof classType !== "string") continue;
        classByNode[nodeId] = classType;
        if (MEDIA_OUTPUT_NODE_RE.test(classType)) media = true;
        if (TEXT_OUTPUT_NODE_RE.test(classType)) text = true;
      }
    }
  } catch {
    /* malformed content → 빈 사실(필드명/런타임 출력 폴백은 호출부가 처리) */
  }
  const facts = { workflow, classByNode, declaredKinds: { media, text } };
  if (_workflowFactsCache.size >= WORKFLOW_CACHE_LIMIT) {
    const oldest = _workflowFactsCache.keys().next().value as string | undefined;
    if (oldest !== undefined) _workflowFactsCache.delete(oldest);
  }
  _workflowFactsCache.set(content, facts);
  return facts;
}

function classByNodeOf(content: string | undefined): Record<string, string> {
  return workflowFactsOf(content).classByNode;
}

export function comfyDeclaredKinds(content: string | undefined): { media: boolean; text: boolean } {
  return workflowFactsOf(content).declaredKinds;
}

// 연결된 텍스트를 주입할 파라미터 key 집합 — '텍스트 입력 노드'(Text Multiline·CLIPTextEncode 등)의
// 텍스트 필드만 대상. model·resolution·filename_prefix 처럼 문자열이어도 설정값인 파라미터는 제외한다
// (사용자가 직접 조절). 노드 class_type 로 판정하고, content 가 없거나 깨졌으면 필드명으로 폴백한다.
const TEXT_INPUT_NODE_RE = /text|string|prompt|multiline/i;
const TEXT_INPUT_FIELD_RE = /^(text|prompt|positive|negative|string)/i;
type ComfyParam = { key: string; type: string };
const EMPTY_COMFY_PARAMS: ComfyParam[] = [];
const _textDriveKeysCache = new WeakMap<
  readonly ComfyParam[],
  Map<string | undefined, ReadonlySet<string>>
>();
export function comfyTextDriveKeys(
  params: ComfyParam[] | undefined,
  content: string | undefined,
): ReadonlySet<string> {
  // params 배열은 SceneCard 갱신 시 불변 교체된다. 배열 정체성+content 로 캐시해 선택·마퀴 렌더에서
  // 같은 필드 선별을 반복하지 않는다. 반환 Set 은 읽기 전용으로 취급한다.
  const paramList = params || EMPTY_COMFY_PARAMS;
  let byContent = _textDriveKeysCache.get(paramList);
  if (!byContent) {
    byContent = new Map();
    _textDriveKeysCache.set(paramList, byContent);
  }
  const cached = byContent.get(content);
  if (cached) return cached;

  const classByNode = classByNodeOf(content); // content 기준 캐시 재사용(반복 JSON.parse 제거)
  const out = new Set<string>();
  for (const p of paramList) {
    if (p.type !== "text") continue;
    const [nid, field = ""] = p.key.split("|");
    const cls = classByNode[nid];
    // 필드명이 텍스트 계열(text/prompt/positive/negative/string)인 것만 대상. class 를 알면 그 노드가
    // 텍스트 입력 노드인지도 함께 확인한다 — 'SaveText' 처럼 class 는 매칭돼도 filename_prefix 같은 설정
    // 문자열엔 연결 텍스트가 새어들지 않게(필드 검사를 항상 적용). class 를 모르면 필드명만으로 판정(폴백).
    const fieldOk = TEXT_INPUT_FIELD_RE.test(field);
    if (cls ? TEXT_INPUT_NODE_RE.test(cls) && fieldOk : fieldOk) out.add(p.key);
  }
  byContent.set(content, out);
  return out;
}

export const sceneEdgeKey = (edge: Pick<SceneEdge, "from" | "to" | "comfyInput" | "comfySourceIndex">) =>
  JSON.stringify([edge.from, edge.to, edge.comfyInput ?? null, edge.comfyInput ? edge.comfySourceIndex ?? null : null]);

export interface ComfyInputPort { key: string; lane: "ref" | "text" | "set"; type: "image" | "video" | "audio" | "text" | "auto" | "set"; label: string; name?: string; named?: boolean; title?: string; enabled?: boolean; reason?: string }
// 목적 글 입력은 실제 출력을 읽는다. 아직 없는 Comfy 출력을 입력 프롬프트로 대신하지 않는다.
export function comfyBoundTextOf(id: string, map: Map<string, SceneCard>, edges: SceneEdge[], overlay?: ComfyOutputsById, seen = new Set<string>()): string | undefined {
  const card = map.get(id);
  if (!card || seen.has(id)) return;
  seen.add(id);
  if (card.kind === "comfy") {
    const outputs = (overlay ? overlay[id] : card.comfyCfg?.outputs)?.filter(output => output.kind === "text" && output.text !== undefined);
    return outputs?.length ? outputs.map(output => output.text).join("\n") : undefined;
  }
  if (card.kind === "text" && card.text?.trim()) return card.text;
  if (card.kind !== "text" && card.kind !== "list") return;
  const list = card.kind === "list" ? collectListInputs(id, map, edges, overlay) : undefined;
  if (list && list.kind !== "text") return;
  const sourceIds = list ? list.sourceIds : edges.filter(edge => edge.to === id && ["text", "list", "comfy"].includes(map.get(edge.from)?.kind || ""))
    .sort((a, b) => (a.order ?? Infinity) - (b.order ?? Infinity)
      || (map.get(a.from)?.y || 0) - (map.get(b.from)?.y || 0) || (map.get(a.from)?.x || 0) - (map.get(b.from)?.x || 0))
    .map(edge => edge.from);
  const values = sourceIds.map(source => comfyBoundTextOf(source, map, edges, overlay, new Set(seen)));
  return values.some(value => value === undefined) ? undefined : values.filter(value => value?.trim()).join("\n");
}

export const COMFY_PROMPT_PLACEHOLDER = "$prompt";
export const COMFY_SET_PLACEHOLDER = "$set";
export const comfyBound = (cfg: SceneComfyCfg | undefined) => cfg?.inputBindingVersion !== undefined || cfg?.inputRoles !== undefined;
export const comfyTextKeys = (cfg: SceneComfyCfg | undefined, metadata = comfyMetadataFor(cfg?.content)): ReadonlySet<string> => comfyRoleBindings(cfg)
  ? comfyPromptKeys(cfg, metadata) : comfyTextDriveKeys(cfg?.params, cfg?.content);

/** 옛 글 칸의 순서는 params 기준이며 화면 파생과 명시 전환이 함께 사용한다. */
export function comfyLegacyRoleConfig(cfg: SceneComfyCfg): SceneComfyCfg {
  if (comfyRoleBindings(cfg)) return cfg;
  const textKeys = comfyTextDriveKeys(cfg.params, cfg.content);
  return { ...cfg, inputBindingVersion: 2, inputRoles: Object.fromEntries([
    ...comfyMediaSlots(cfg).filter(slot => cfg.inputBindingVersion === undefined || cfg.paramExposed?.includes(slot.key)).map(slot => [slot.key, "multimodal" as const]),
    ...[...textKeys].map(key => [key, "prompt" as const]),
  ]), params: cfg.params?.map(param => textKeys.has(param.key) ? { ...param, inputType: "STRING" } : param) };
}
const comfyPortsCache = new WeakMap<SceneComfyCfg, { content: string | undefined; exposed: string[] | undefined;
  params: SceneComfyCfg["params"]; version: SceneComfyCfg["inputBindingVersion"]; ports: ComfyInputPort[];
  revision?: number; scope?: string; metadata?: ComfyMetadata; roles?: [string, unknown][]; values?: [string, unknown][]; cuts?: string;
  plan?: string; nodes?: string; owners?: [string, unknown][] }>();
const sameComfyEntries = (entries: [string, unknown][], values: Record<string, unknown> = {}) =>
  entries.length === Object.keys(values ?? {}).length && entries.every(([key, value]) => ownEntry(values ?? {}, key) === value);
type ComfyMultimodalCandidate = ComfyInputPort & { capacity: number; group?: true; fields?: string[]; cutFields?: string[] };
const comfyCandidatesCache = new WeakMap<SceneComfyCfg, { content: string | undefined; metadata: ComfyMetadata | undefined; revision: number;
  values: [string, unknown][]; cuts: string; plan: string; candidates: ComfyMultimodalCandidate[] }>();
const comfySlotsCache = new WeakMap<SceneComfyCfg, { content: string | undefined; slots: ComfyInputPort[] }>();

/** 옛 순서 주입과 같은 슬롯 순서. 화면용 자동 점과 명시 전환에서만 사용한다. */
export function comfyMediaSlots(cfg: SceneCard["comfyCfg"]): ComfyInputPort[] {
  if (!cfg) return [];
  const cached = comfySlotsCache.get(cfg);
  if (cached && cached.content === cfg.content) return cached.slots;
  const graph = parseComfyWorkflow(cfg?.content || "");
  const ports = graph.nodes.flatMap(node => node.inputs.filter(input => !input.link && comfyMediaInput(node, input.field)).map(input => ({
    key: `${node.id}|${input.field}`, lane: "ref" as const, type: input.field === "image" ? "image" as const : input.field === "audio" ? "audio" as const : "video" as const,
    label: `${input.field} #${node.id} · ${node.title}`,
  })));
  const order = (key: string) => {
    const id = key.split("|")[0];
    const numbers = graph.links.filter(link => link.from === id).flatMap(link => { const match = /(\d+)\s*$/.exec(link.field); return match ? [Number(match[1])] : []; });
    return numbers.length ? Math.min(...numbers) : Infinity;
  };
  const slots = [...ports.filter(port => port.type === "image").sort((a, b) => order(a.key) - order(b.key)
    || (a.key.split("|")[0] < b.key.split("|")[0] ? -1 : 1)), ...ports.filter(port => port.type === "video"), ...ports.filter(port => port.type === "audio")];
  comfySlotsCache.set(cfg, { content: cfg.content, slots });
  return slots;
}

/** 기존 로더 → 활성 빈 일반 칸 → 묶음. 역할 편집과 배정이 같은 목적 목록을 읽는다. */
export function comfyMultimodalCandidates(cfg: SceneCard["comfyCfg"], metadata = comfyMetadataFor(cfg?.content)): ComfyMultimodalCandidate[] {
  if (!cfg) return [];
  const cached = comfyCandidatesCache.get(cfg);
  if (cached && cached.content === cfg.content && cached.metadata === metadata && cached.revision === comfyMetadataRevision() && cached.cuts === JSON.stringify(cfg.cutLinks) && cached.plan === JSON.stringify(cfg.inputGroupPlan) && sameComfyEntries(cached.values, cfg.paramValues)) return cached.candidates;
  const original = parseComfyWorkflow(cfg.content || ""), sourceMetadata = metadata;
  metadata ??= {};
  const graph = comfyDisplayOrder(comfyCutGraph(cfg, metadata), metadata);
  let cutNodes = original.nodes;
  try { cutNodes = parseComfyWorkflow(comfyRunContent(cfg)).nodes; } catch { /* 손상된 끊김도 안내·풀기 화면은 열어 둔다. */ }
  const inactive = comfyInactiveSources(original, graph);
  const values = comfyFileValues(original);
  const loaders = comfyMediaSlots(cfg).filter(slot => !inactive.has(slot.key.split("|")[0]) && typeof values[slot.key] === "string")
    .map(slot => ({ ...slot, capacity: 1 }));
  const blank: ComfyMultimodalCandidate[] = [], groups: typeof blank = [];
  for (const node of graph.nodes) {
    if (inactive.has(node.id) || ["LoadImage", "LoadImageMask", "LoadVideo", "VHS_LoadVideo", "VHS_LoadVideoPath", "LoadAudio"].includes(node.classType)) continue;
    const source = cutNodes.find(item => item.id === node.id)!;
    const effective = { ...Object.fromEntries(source.inputs.map(input => [input.field, input.value])),
      ...Object.fromEntries(Object.entries(cfg?.paramValues ?? {}).filter(([key]) => key.startsWith(node.id + "|")).map(([key, value]) => [key.slice(node.id.length + 1), value])) };
    const resolved = resolveComfyInputs(ownEntry(metadata, node.classType), effective);
    if (resolved.error || node.id.includes(":")) continue;
    for (const [field, definition] of resolved.active) {
      const grow = definition.autogrow, kind = grow?.type ?? definition.type;
      if (!["IMAGE", "VIDEO", "AUDIO"].includes(kind)) continue;
      const port = { key: `${node.id}|${field}`, lane: "ref" as const, type: kind.toLowerCase() as "image" | "video" | "audio", label: `${field} #${node.id} · ${node.title}` };
      if (grow?.injectable) {
        const fileNode = original.nodes.find(item => item.id === node.id)!;
        const last = Math.max(-1, ...grow.names.flatMap((name, index) => fileNode.inputs.some(input => input.field === `${field}.${name}`) ? [index] : []));
        const cutFields = grow.names.map(name => `${field}.${name}`).filter(path => comfyCutKeys(cfg.cutLinks).includes(`${node.id}|${path}`));
        const plan = cfg.inputGroupPlan?.[port.key];
        const fields = Array.isArray(plan?.fields) && plan.fields.every(path => typeof path === "string")
          ? [...new Set([...cutFields, ...plan.fields])].filter(path => !source.inputs.some(input => input.field === path))
          : [...cutFields, ...grow.names.slice(last + 1).map(name => `${field}.${name}`).filter(path => !cutFields.includes(path))];
        groups.push({ ...port, group: true, capacity: fields.length, fields, cutFields });
      } else if (!grow && !definition.widget && !source.inputs.some(input => input.field === field)) blank.push({ ...port, capacity: 1 });
    }
  }
  const candidates = [...loaders, ...blank, ...groups];
  comfyCandidatesCache.set(cfg, { content: cfg.content, metadata: sourceMetadata, revision: comfyMetadataRevision(), values: Object.entries(cfg.paramValues ?? {}), cuts: JSON.stringify(cfg.cutLinks), plan: JSON.stringify(cfg.inputGroupPlan), candidates });
  return candidates;
}

export function comfyMultimodalSlots(cfg: SceneCard["comfyCfg"], metadata = comfyMetadataFor(cfg?.content)) {
  return comfyMultimodalCandidates(cfg, metadata).filter(slot => cfg?.inputRoles?.[slot.key] === "multimodal");
}

export function comfyVisibleExposed(card: SceneCard, cards: Map<string, SceneCard>, edges: SceneEdge[]): string[] {
  const exposed = card.comfyCfg?.paramExposed || [];
  if (comfyBound(card.comfyCfg) || !edges.some(edge => edge.to === card.id
    && !["text", "set"].includes(resolveEdgeRole(edge, cards, {}, edges)))) return exposed;
  return [...new Set([...exposed, ...comfyMediaSlots(card.comfyCfg).map(port => port.key)])];
}

/** 카드의 노출 순서 안에서 파랑 → 보라. 숫자·선택 칸은 입력점이 아니다. */
export function comfyInputPorts(cfg: SceneCard["comfyCfg"], metadata = comfyMetadataFor(cfg?.content)): ComfyInputPort[] {
  if (!cfg) return [];
  const cached = comfyPortsCache.get(cfg);
  const revision = comfyRoleBindings(cfg) ? comfyMetadataRevision() : undefined;
  const scope = comfyRoleBindings(cfg) ? comfyMetadataScope() : undefined;
  if (cached && cached.content === cfg.content && cached.exposed === cfg.paramExposed && cached.params === cfg.params && cached.version === cfg.inputBindingVersion
    && cached.revision === revision && cached.scope === scope && (!comfyRoleBindings(cfg) || cached.metadata === metadata) && cached.cuts === JSON.stringify(cfg.cutLinks) && cached.plan === JSON.stringify(cfg.inputGroupPlan)
    && (!comfyRoleBindings(cfg) || sameComfyEntries(cached.roles ?? [], cfg.inputRoles) && sameComfyEntries(cached.values ?? [], cfg.paramValues))
    && (!comfyNodeBindings(cfg) || cached.nodes === JSON.stringify(cfg.inputNodes) && sameComfyEntries(cached.owners ?? [], cfg.inputNodeOf))) return cached.ports;
  if (comfyNodeBindings(cfg)) {
    const error = comfyInputNodesError(cfg);
    if (error) return [];
    const slots = comfyMultimodalSlots(cfg, metadata), prompts = comfyPromptKeys(cfg, metadata);
    const ports: ComfyInputPort[] = [...(["ref", "text"] as const).flatMap(kind => cfg.inputNodes!.filter(node => node.kind === kind).map((node, index) => {
      const keys = Object.keys(cfg.inputRoles!).filter(key => cfg.inputNodeOf![key] === node.id && cfg.inputRoles![key] === (kind === "ref" ? "multimodal" : "prompt"));
      const base = comfyInputNodeName({ kind }, index), label = comfyInputNodeName(node, index);
      const named = comfyInputNodeNamed(node);
      const reason = !keys.length ? `안쪽 ${label} 에 이은 칸이 없습니다` : keys.some(key => kind === "ref" ? !slots.some(slot => slot.key === key) : !prompts.has(key))
        ? "현재 옵션에 없는 입력 — 안쪽에서 역할을 확인하세요" : undefined;
      return { key: comfyInputNodeKey(node), lane: kind, type: kind === "ref" ? "auto" as const : "text" as const,
        label, name: label, named, title: `${label}${named ? ` · ${base}` : ""}${keys.length ? `${named ? " → " : " · "}${keys[0]}${keys.length > 1 ? ` 외 ${keys.length - 1}` : ""}` : ""}`, enabled: !reason, reason };
    })), { key: COMFY_SET_PLACEHOLDER, lane: "set", type: "set", label: "SET", name: "SET", named: false, enabled: true }];
    comfyPortsCache.set(cfg, { content: cfg.content, exposed: cfg.paramExposed, params: cfg.params, version: cfg.inputBindingVersion,
      revision, scope, metadata, cuts: JSON.stringify(cfg.cutLinks), plan: JSON.stringify(cfg.inputGroupPlan), roles: Object.entries(cfg.inputRoles ?? {}), values: Object.entries(cfg.paramValues ?? {}),
      nodes: JSON.stringify(cfg.inputNodes), owners: Object.entries(cfg.inputNodeOf ?? {}), ports });
    return ports;
  }
  if (cfg.inputBindingVersion === 2) {
    const slots = comfyMultimodalSlots(cfg, metadata);
    const invalidMedia = Object.entries(cfg.inputRoles ?? {}).some(([key, role]) => role === "multimodal" && !slots.some(slot => slot.key === key));
    const media = slots.length > 0 && !invalidMedia;
    const prompts = [...comfyPromptKeys(cfg, metadata)];
    const ports: ComfyInputPort[] = [
      { key: "", lane: "ref", type: "auto", label: "Multimodal", title: `Ref 1${slots.length ? ` · ${slots[0].key}${slots.length > 1 ? ` 외 ${slots.length - 1}` : ""}` : ""}`, enabled: media, reason: media ? undefined : invalidMedia ? "현재 옵션에 없는 입력 — 안쪽에서 역할을 확인하세요" : "안쪽에서 활성 미디어 칸을 Multimodal로 표시하세요" },
      ...(prompts.length ? prompts.map((key, index) => ({ key, title: `Text ${index + 1} · ${key}`, lane: "text" as const, type: "text" as const, label: "Prompt", enabled: true }))
        : [{ key: COMFY_PROMPT_PLACEHOLDER, lane: "text" as const, type: "text" as const, label: "Prompt", enabled: false, reason: "안쪽에서 글 칸을 Prompt로 표시하세요" }]),
      { key: COMFY_SET_PLACEHOLDER, lane: "set", type: "set", label: "SET", enabled: true },
    ];
    const nodes = comfyDisplayInputNodes(cfg, -300, metadata);
    for (const port of ports) {
      const index = port.lane === "text" ? Math.max(0, prompts.indexOf(port.key)) : 0;
      const node = nodes.filter(node => node.kind === port.lane)[index];
      port.name = port.lane === "set" ? "SET" : node ? comfyInputNodeName(node, index) : undefined;
      port.named = false;
    }
    comfyPortsCache.set(cfg, { content: cfg.content, exposed: cfg.paramExposed, params: cfg.params, version: cfg.inputBindingVersion,
      revision, scope, metadata, cuts: JSON.stringify(cfg.cutLinks), plan: JSON.stringify(cfg.inputGroupPlan), roles: Object.entries(cfg.inputRoles ?? {}), values: Object.entries(cfg.paramValues ?? {}), ports });
    return ports;
  }
  if (cfg.inputBindingVersion !== undefined && cfg.inputBindingVersion !== 1) return [];
  const graph = parseComfyWorkflow(cfg?.content || "");
  const textKeys = comfyTextDriveKeys(cfg?.params, cfg?.content);
  const ports: ComfyInputPort[] = [];
  for (const key of cfg?.paramExposed || []) {
    const [id, field] = key.split("|");
    const node = graph.nodes.find(item => item.id === id);
    if (!node?.inputs.some(input => input.field === field && !input.link)) continue;
    if (comfyMediaInput(node, field)) ports.push({ key, lane: "ref", type: field === "image" ? "image" : field === "audio" ? "audio" : "video", label: `${field} #${id} · ${node.title}` });
    else if (textKeys.has(key)) ports.push({ key, lane: "text", type: "text", label: `${field} #${id} · ${node.title}` });
  }
  const ordered: ComfyInputPort[] = [...(cfg.inputBindingVersion === 1 ? [{ key: "", lane: "ref" as const, type: "auto" as const, label: "레퍼런스(자동)" }] : []), ...ports.filter(port => port.lane === "ref"), ...ports.filter(port => port.lane === "text"),
    { key: COMFY_SET_PLACEHOLDER, lane: "set", type: "set", label: "SET", enabled: true }];
  comfyPortsCache.set(cfg, { content: cfg.content, exposed: cfg.paramExposed, params: cfg.params, version: cfg.inputBindingVersion, ports: ordered });
  return ordered;
}

/** 점 좌표는 그대로 두고 편집할 때만 카드와 세로 클릭 영역을 함께 늘린다. */
export function comfyMinCardHeight(cfg: SceneCard["comfyCfg"]): number {
  const ports = comfyInputPorts(cfg);
  if (comfyRoleBindings(cfg)) return 64 + (ports.length - 1) * 28;
  const count = comfyBound(cfg) ? ports.length - 1 : comfyTextKeys(cfg).size ? 2 : 1;
  return (count + 1) * 26 + 33; // scene-port의 16px 고리와 위아래 8.5px 클릭 여백
}

export function comfyPortDelta(card: SceneCard, key: string, metadata = comfyMetadataFor(card.comfyCfg?.content)): number {
  const ports = comfyInputPorts(card.comfyCfg, metadata), index = ports.findIndex(port => port.key === key);
  // 버전 2 — 생성 카드(SceneBoard laneDelta)와 같은 규칙: 카드 세로 가운데에 대칭, 간격 26px(짧으면 좁힘). Jay 11-27 '카드에 맞춰서 정렬'.
  if (comfyRoleBindings(card.comfyCfg))
    return index < 0 || ports.length <= 1 ? 0 : (index - (ports.length - 1) / 2) * Math.min(26, Math.max(8, ((card.h ?? 150) - 16) / (ports.length - 1)));
  if (!comfyBound(card.comfyCfg)) {
    const count = comfyTextKeys(card.comfyCfg).size ? 2 : 1;
    const gap = Math.min(26, Math.max(8, ((card.h ?? 130) - 16) / Math.max(1, count - 1)));
    return key === COMFY_SET_PLACEHOLDER ? (count - 1) / 2 * gap + 26 : 0;
  }
  const count = ports.length - 1;
  const gap = Math.min(26, Math.max(8, ((card.h ?? 130) - 16) / Math.max(1, count - 1)));
  if (key === COMFY_SET_PLACEHOLDER) return (count - 1) / 2 * gap + 26;
  return index < 0 || count <= 1 ? 0 : (index - (count - 1) / 2) * gap;
}

/** 목적 없는 미디어는 자동 점, 글은 맞는 후보가 하나일 때만 연결한다. */
function isSetSource(from: SceneCard, cards: Map<string, SceneCard>, edges: SceneEdge[]): boolean {
  const source = from.kind === "input" ? cards.get(resolveInputSourceId(from.id, cards, edges) || "") : from;
  return source?.kind === "set" || (source?.kind === "list" &&
    collectListInputs(source.id, cards, resolvePortEdges(cards, edges, false)).kind === "set");
}

export function selectComfyInput(from: SceneCard, to: SceneCard, cards: Map<string, SceneCard>, edges: SceneEdge[], key?: string): string | undefined {
  if (isSetSource(from, cards, edges)) return key === undefined || key === COMFY_SET_PLACEHOLDER ? COMFY_SET_PLACEHOLDER : undefined;
  if (to.comfyCfg?.inputBindingVersion !== 1 && !comfyRoleBindings(to.comfyCfg)) return;
  const candidates = comfyInputPorts(to.comfyCfg).filter(port => comfyPortAcceptsSource(port, from, to, cards, edges));
  if (comfyNodeBindings(to.comfyCfg)) {
    const lane = candidates.some(port => port.lane === "ref") ? "ref" : "text";
    if (key === undefined && comfyInputPorts(to.comfyCfg).filter(port => port.lane === lane).length !== 1) return;
    const ports = candidates.filter(port => key === undefined ? port.lane === lane : port.key === key);
    if (ports.length !== 1) return;
    const port = ports[0], sourceId = resolveInputSourceId(from.id, cards, edges);
    if (edges.some(edge => edge.to === to.id && edge.comfyInput === port.key && (port.lane !== "ref" || resolveInputSourceId(edge.from, cards, edges) === sourceId))) return;
    return port.key;
  }
  if (key === "" || (key === undefined && candidates.some(port => port.type === "auto"))) {
    if (!candidates.some(port => port.type === "auto")) return;
    const sourceId = resolveInputSourceId(from.id, cards, edges);
    if (resolvePortEdges(cards, edges).some(edge => edge.to === to.id && !edge.comfyInput && edge.from === sourceId)) return;
    return "";
  }
  const ports = candidates.filter(port => key === undefined || port.key === key);
  if (ports.length !== 1 || edges.some(edge => edge.to === to.id && edge.comfyInput === ports[0].key)) return;
  return ports[0].key;
}

export function comfyConnectionReason(from: SceneCard, to: SceneCard, cards: Map<string, SceneCard>, edges: SceneEdge[], key?: string): string | undefined {
  if (to.kind === "comfy" && key === COMFY_SET_PLACEHOLDER && !isSetSource(from, cards, edges)) return "SET 입력점에는 SET 또는 SET List만 연결할 수 있습니다";
  if (to.kind !== "comfy" || !comfyBound(to.comfyCfg) || selectComfyInput(from, to, cards, edges, key) !== undefined) return;
  if (key === undefined && comfyNodeBindings(to.comfyCfg)) return "입력점이 여러 개이거나 연결할 수 없습니다 — 목적 Ref·Text 점을 고르세요";
  const port = comfyInputPorts(to.comfyCfg).find(item => item.key === key);
  return port?.reason || "연결할 수 없습니다 — 역할·입력 종류·중복을 확인하고 Prompt가 여러 개면 목적 점을 고르세요";
}

function comfyPortAcceptsSource(port: ComfyInputPort, from: SceneCard, to: SceneCard, cards: Map<string, SceneCard>, edges: SceneEdge[]): boolean {
  if (port.enabled === false) return false;
  const source = from.kind === "input" ? cards.get(resolveInputSourceId(from.id, cards, edges) || "") : from;
  if (!source) return false;
  const setSource = isSetSource(source, cards, edges);
  if (port.type === "set" || setSource) return port.type === "set" && setSource;
  if (port.type === "auto") {
    if (source.kind === "comfy") {
      const declared = comfyDeclaredKinds(source.comfyCfg?.content);
      return declared.media || !declared.text || !!source.comfyCfg?.outputs?.some(output => output.kind !== "text");
    }
    return resolveEdgeRole({ id: "", from: source.id, to: to.id }, cards, {}, edges) !== "text";
  }
  if (source.kind === "comfy" && port.type === "text")
    return comfyDeclaredKinds(source.comfyCfg?.content).text || !!source.comfyCfg?.outputs?.some(output => output.kind === "text");
  if (source.kind === "reference" && port.type !== "text" && source.refs?.length)
    return source.refs.some(ref => refMediaType(ref) === port.type);
  const role = resolveEdgeRole({ id: "", from: source.id, to: to.id }, cards, {}, edges);
  return (role === "text") === (port.type === "text");
}

// Comfy 출력을 생성물로 저장할 때 '생성 정보'에 담을 표준 메타(model·비율·해상도·영상길이)를 뽑는다.
// 워크플로 원문의 노드 입력에서 baked 값을 먼저 읽고, 사용자가 노출·조절한 값(paramValues)으로 덮어쓴다
// (실제 사용값 우선). 여러 노드에 같은 필드가 있으면 마지막 값이 남는다(일반 이미지 워크플로는 1개).
// ★표준 메타 키 → 워크플로 입력 필드명(들). Seedance 등은 평탄 점표기(model.ratio·model.resolution·model.duration)를
//   쓰므로 alias 로 매핑해 잡는다. duration 은 영상 길이(초) → params.duration 으로 저장돼 힉스필드처럼 생성정보에 표시.
const COMFY_META_FIELDS: Record<string, readonly string[]> = {
  model: ["model"],
  aspect_ratio: ["aspect_ratio", "ratio", "model.ratio"],
  resolution: ["resolution", "model.resolution"],
  duration: ["duration", "model.duration"],
};
// 입력 필드명 → 표준 메타 키(노출·조절값 paramValues 매칭용). 없으면 null.
function comfyMetaKeyForField(field: string): string | null {
  for (const [metaKey, aliases] of Object.entries(COMFY_META_FIELDS))
    if (aliases.includes(field)) return metaKey;
  return null;
}
export function comfyGenMeta(
  content: string | undefined,
  params: { key: string; type: string }[] | undefined,
  paramValues: Record<string, string | number | boolean> | undefined,
): Record<string, string | number | boolean> {
  const out: Record<string, string | number | boolean> = {};
  const workflow = workflowFactsOf(content).workflow;
  if (workflow)
    for (const node of Object.values(workflow)) {
      const inputs = (node as { inputs?: unknown } | null)?.inputs;
      if (!inputs || typeof inputs !== "object" || Array.isArray(inputs)) continue;
      for (const [metaKey, aliases] of Object.entries(COMFY_META_FIELDS))
        for (const alias of aliases) {
          const value = (inputs as Record<string, unknown>)[alias];
          if (
            typeof value === "string" ||
            typeof value === "number" ||
            typeof value === "boolean"
          ) {
            out[metaKey] = value;
            break; // 이 메타 키는 첫 매칭 alias 로 확정
          }
        }
    }
  for (const p of params || []) {
    const field = p.key.split("|")[1] || "";
    const metaKey = comfyMetaKeyForField(field);
    const v = paramValues?.[p.key];
    if (metaKey && v != null) out[metaKey] = v;
  }
  return out;
}

// 한 카드가 '제공하는 텍스트'. 텍스트 노드(연결된 텍스트 입력 + 자기 텍스트), comfy 텍스트 출력,
// 텍스트 리스트를 재귀적으로 합친다(seen 으로 사이클 차단). 그 외 종류는 빈 문자열.
// comfy 의 '입력 프롬프트'(구동 텍스트) — 텍스트 출력이 없어도 리스트/텍스트로 넘길 원천.
//  연결된 상류 텍스트(incomingTextOf) 우선, 없으면 노출된 text 파라미터 값. saveComfyToLibrary 의 promptText 규칙과 일관.
export function comfyInputPromptTextOf(
  cardId: string,
  cardsById: Map<string, SceneCard>,
  edges: SceneEdge[],
  seen: Set<string> = new Set(),
  overlay?: ComfyOutputsById,
): string {
  const card = cardsById.get(cardId);
  if (!card || card.kind !== "comfy") return "";
  const cfg = card.comfyCfg;
  const keys = [...comfyTextKeys(cfg)];
  if (comfyRoleBindings(cfg)) {
    const resolved = resolvePortEdges(cardsById, edges);
    const file = comfyFileValues(parseComfyWorkflow(cfg.content || ""));
    return keys.map(key => {
      const edge = resolved.find(item => item.to === cardId && item.comfyInput === (comfyNodeBindings(cfg) ? `$text|${cfg.inputNodeOf?.[key]}` : key));
      return edge ? comfyBoundTextOf(edge.from, cardsById, resolved, overlay, new Set(seen)) ?? "" : String(cfg.paramValues?.[key] ?? file[key] ?? "");
    }).filter(text => text.trim()).join("\n");
  }
  const linked = incomingTextOf(cardId, cardsById, edges, seen, overlay);
  if (linked.trim()) return linked;
  return keys
    .map((k) => String(cfg?.paramValues?.[k] ?? ""))
    .filter((t) => t.trim())
    .join("\n");
}

export function effectiveTextOf(
  cardId: string,
  cardsById: Map<string, SceneCard>,
  edges: SceneEdge[],
  seen: Set<string> = new Set(),
  overlay?: ComfyOutputsById,
): string {
  const card = cardsById.get(cardId);
  if (!card || seen.has(cardId)) return "";
  seen.add(cardId);
  if (card.kind === "comfy") {
    // 텍스트 출력이 있으면 그것, 없으면 입력 프롬프트(영상 생성 comfy 처럼 텍스트 출력 노드가 없는 경우).
    const outputText = comfyOutputTexts(card, overlay).join("\n");
    return outputText.trim()
      ? outputText
      : comfyInputPromptTextOf(cardId, cardsById, edges, seen, overlay);
  }
  if (card.kind === "list") {
    const li = collectListInputs(cardId, cardsById, edges, overlay, seen);
    return li.kind === "text" ? li.text : "";
  }
  if (card.kind === "text") {
    // 사용자가 채택/편집한 자기 텍스트가 있으면 그것을 쓴다(내가 적은 것 우선).
    if ((card.text || "").trim()) return card.text as string;
    // 아직 자기 텍스트가 없으면 연결된 텍스트 소스(comfy 등)를 그대로 라이브로 사용한다.
    return incomingTextOf(cardId, cardsById, edges, seen, overlay);
  }
  return "";
}

// 텍스트 노드로 '들어오는' 텍스트(자기 텍스트 제외) — 연결된 텍스트 제공 소스들을 순서대로 합친다.
export function incomingTextOf(
  cardId: string,
  cardsById: Map<string, SceneCard>,
  edges: SceneEdge[],
  seen: Set<string> = new Set(),
  overlay?: ComfyOutputsById,
): string {
  const incoming = edges
    .filter((e) => e.to === cardId)
    .map((e) => ({ e, c: cardsById.get(e.from) }))
    .filter((x): x is { e: SceneEdge; c: SceneCard } => !!x.c);
  const textOf = cardsById.get(cardId)?.kind === "text" ? linkedTextOf : effectiveTextOf;
  return sortByOrder(incoming)
    .map((s) => textOf(s.c.id, cardsById, edges, seen, overlay))
    .filter((t) => t.trim())
    .join("\n");
}

// comfy 노드가 리스트에서 어떤 종류로 취급될지 — 미디어(이미지·영상) 출력이면 generation 류,
//  텍스트 전용 출력이면 text 류. 아직 워크플로도 출력도 없어 판정 불가면 null(연결은 되나 내용은 invalid).
//  판정 근거: 저장된 생성물(variantIds) / 워크플로 출력선언(comfyDeclaredKinds) / 실행 결과(comfyOutputMedia·Texts).
type ListComfySourceKind = "generation" | "text";
function comfyListSourceKind(
  card: SceneCard,
  cardsById: Map<string, SceneCard>,
  edges: SceneEdge[],
  overlay?: ComfyOutputsById,
  seen: Set<string> = new Set(),
): ListComfySourceKind | null {
  if (card.kind !== "comfy") return null;
  const declared = comfyDeclaredKinds(card.comfyCfg?.content);
  // ★미디어 우선 — 이미지/영상 생성 comfy 는 프롬프트가 있어도 generation(미디어 리스트 회귀 방지).
  if (variantIds(card).length > 0 || declared.media || comfyOutputMedia(card, overlay).length > 0)
    return "generation";
  // 미디어가 아니면 텍스트 — 출력 텍스트 또는 입력 프롬프트(텍스트 출력 노드 없는 comfy 도 프롬프트로 인식).
  if (
    declared.text ||
    comfyOutputTexts(card, overlay).length > 0 ||
    comfyInputPromptTextOf(card.id, cardsById, edges, new Set(seen), overlay).trim()
  )
    return "text";
  return null;
}

function collectListInputsIndexed(
  listId: string,
  cardsById: Map<string, SceneCard>,
  edges: SceneEdge[],
  overlay?: ComfyOutputsById,
  seen: Set<string> = new Set(), // 텍스트 상류 추적 시 순환 차단(effectiveTextOf 체인과 공유)
  incomingByTarget?: IncomingEdgeIndex,
): ListInputs {
  const sources = incomingEdgesOf(listId, edges, incomingByTarget)
    .map((e) => ({ e, c: cardsById.get(e.from) }))
    .filter((x): x is { e: SceneEdge; c: SceneCard } => !!x.c);
  if (!sources.length)
    return { kind: "empty", sourceIds: [], generationCardIds: [], referenceCardIds: [], setCardIds: [], text: "" };
  const sorted = sortByConnectionOrder(sources);
  const sourceIds = sorted.map((s) => s.c.id); // 직접 소스(행표시·reorder용) — 중첩이어도 그대로.

  // 중첩 수집 순환 차단 — 하위 list 로 내려갈 때 이 listId 를 경로에 넣는다(자기참조·A→B→A 방지).
  //  effectiveTextOf(list) 가 이미 listId 를 seen 에 넣고 올 수 있어, 여기선 하위로 내려갈 때만 검사한다.
  const pathSeen = new Set(seen);
  pathSeen.add(listId);

  // comfy 는 출력 종류에 따라 generation·text 로 분류(카드당 1회 판정 캐시).
  const comfyKinds = new Map<string, ListComfySourceKind | null>();
  const listComfyKindOf = (c: SceneCard) => {
    if (c.kind !== "comfy") return null;
    if (!comfyKinds.has(c.id))
      comfyKinds.set(c.id, comfyListSourceKind(c, cardsById, edges, overlay, new Set(pathSeen)));
    return comfyKinds.get(c.id) ?? null;
  };
  // 중첩 list 는 1회만 재귀 판정(캐시). 순환이면 null.
  const nestedLists = new Map<string, ListInputs | null>();
  const nestedListInputsOf = (c: SceneCard): ListInputs | null => {
    if (c.kind !== "list") return null;
    if (pathSeen.has(c.id)) return null; // list 사이클/자기참조
    if (!nestedLists.has(c.id))
      nestedLists.set(
        c.id,
        collectListInputsIndexed(c.id, cardsById, edges, overlay, new Set(pathSeen), incomingByTarget),
      );
    return nestedLists.get(c.id) ?? null;
  };

  type SourceKind = "generation" | "text" | "reference" | "set" | "other";
  const sourceKindOf = (c: SceneCard): SourceKind => {
    if (c.kind === "generation" || c.kind === "kt" || c.kind === "render") return "generation";
    if (c.kind === "text") return "text";
    if (c.kind === "set") return "set";
    if (c.kind === "reference") return "reference";
    const comfyKind = listComfyKindOf(c);
    if (comfyKind) return comfyKind;
    if (c.kind === "list") {
      const li = nestedListInputsOf(c);
      if (li?.kind === "generation" || li?.kind === "text" || li?.kind === "reference" || li?.kind === "set") return li.kind;
      return "other";
    }
    return "other";
  };
  const classified = sorted.map((s) => ({ ...s, sourceKind: sourceKindOf(s.c) }));

  if (classified.every((s) => s.sourceKind === "set")) {
    const ids = [...new Set(classified.flatMap(({ c }) => c.kind === "set" ? [c.id] : nestedListInputsOf(c)?.setCardIds || []))];
    const current = new Set(ids);
    const setCardIds: string[] = [];
    for (const id of [...(cardsById.get(listId)?.listOrder || []), ...ids])
      if (current.delete(id)) setCardIds.push(id);
    return { kind: "set", sourceIds, setCardIds, generationCardIds: [], referenceCardIds: [], text: "" };
  }
  if (classified.some((s) => s.sourceKind === "set"))
    return { kind: "mixed", sourceIds, setCardIds: [], generationCardIds: [], referenceCardIds: [], text: "" };

  // generation kind: 중첩 list/render 를 그 안 생성물 id 로 펼친다(순서보존·중복제거).
  const generationIdsFrom = (c: SceneCard): string[] => {
    if (c.kind === "generation" || c.kind === "kt") return [c.id];
    if (listComfyKindOf(c) === "generation") return [c.id]; // comfy 는 id 로(소비처가 특수처리)
    if (c.kind === "render") return collectRenderGenCardIds(c.id, cardsById, edges);
    if (c.kind === "list") {
      const li = nestedListInputsOf(c);
      return li?.kind === "generation" ? li.generationCardIds : [];
    }
    return [];
  };

  const nestedResults = () => {
    const results: Record<string, string[]> = Object.create(null);
    for (const { c } of classified) if (c.kind === "list") Object.assign(results, nestedListInputsOf(c)?.splitResults);
    return results;
  };
  if (classified.every((s) => s.sourceKind === "generation")) {
    const generationCardIds: string[] = [];
    const seenGen = new Set<string>();
    for (const s of classified)
      for (const id of generationIdsFrom(s.c))
        if (!seenGen.has(id)) {
          seenGen.add(id);
          generationCardIds.push(id);
        }
    // 개별로 펼친 것 — 중첩 리스트가 고른 것(그 리스트의 펼침·순서·눈을 따른다) + 이 리스트가 직접 이은 생성 카드 중 고른 것
    const listCard = cardsById.get(listId);
    const own = new Set(listCard?.listSplit || []);
    const hidden = new Set(listCard?.listHidden || []);
    const splitResults = nestedResults();
    for (const s of classified)
      if (s.c.kind === "generation" && own.has(s.c.id)) splitResults[s.c.id] = listResultIds(listCard, s.c).filter((id) => !hidden.has(id));
    return { kind: "generation", sourceIds, generationCardIds, referenceCardIds: [], setCardIds: [], text: "", ...(Object.keys(splitResults).length ? { splitResults } : {}) };
  }
  if (classified.every((s) => s.sourceKind === "text"))
    return {
      kind: "text",
      sourceIds,
      generationCardIds: [],
      referenceCardIds: [], setCardIds: [],
      // 텍스트 소스는 상류(comfy 등)까지 따라 읽는다. 중첩 list 는 그 리스트의 합친 텍스트를 쓴다.
      text: classified
        .map((s) =>
          s.c.kind === "list"
            ? nestedListInputsOf(s.c)?.text ?? ""
            : effectiveTextOf(s.c.id, cardsById, edges, new Set(pathSeen), overlay),
        )
        .join("\n"),
    };
  // 레퍼런스 + 생성물(생성 카드·생성 Comfy·렌더·생성물 리스트)만 섞였어도 레퍼런스 리스트다 — 생성물 항목은 그 결과물이 레퍼런스
  //  (Jay 2026-10-22: 가져온 생성물을 레퍼런스들과 한 리스트에 넣으면 '잘못된 입력'이었다). 생성물만이면 위의 생성물 리스트 그대로.
  //  항목 해석은 소비처가 항목 카드의 kind 로 한다(reference = 그 refs, 그 밖 = 생성물 리스트와 같은 결과물).
  if (classified.every((s) => s.sourceKind === "reference" || s.sourceKind === "generation")) {
    const referenceCardIds: string[] = [];
    const seenRef = new Set<string>();
    for (const s of classified) {
      const ids =
        s.sourceKind === "generation"
          ? generationIdsFrom(s.c)
          : s.c.kind === "reference"
            ? [s.c.id]
            : s.c.kind === "list"
              ? nestedListInputsOf(s.c)?.referenceCardIds ?? []
              : [];
      for (const id of ids)
        if (!seenRef.has(id)) {
          seenRef.add(id);
          referenceCardIds.push(id);
        }
    }
    // 중첩/무선 리스트는 여러 레퍼런스가 연결선 하나로 들어오므로 edge.order 만으로 개별 순서를
    // 저장할 수 없다. 대상 리스트 카드의 listOrder 를 우선 적용하고 새로 들어온 항목은 뒤에 붙인다.
    const current = new Set(referenceCardIds);
    const ordered: string[] = [];
    for (const id of cardsById.get(listId)?.listOrder || [])
      if (current.delete(id)) ordered.push(id);
    for (const id of referenceCardIds)
      if (current.delete(id)) ordered.push(id);
    const splitResults = nestedResults();
    return {
      kind: "reference",
      ...(Object.keys(splitResults).length ? { splitResults } : {}),
      sourceIds,
      generationCardIds: [],
      referenceCardIds: ordered, setCardIds: [],
      text: "",
    };
  }
  // 그 외: gen+text 혼합이면 mixed, 텍스트와 reference·미판정 comfy·중첩미지원 등이 섞이면 invalid.
  const hasNonGenText = classified.some(
    (s) => s.sourceKind !== "generation" && s.sourceKind !== "text",
  );
  return {
    kind: hasNonGenText ? "invalid" : "mixed",
    sourceIds,
    generationCardIds: [],
    referenceCardIds: [], setCardIds: [],
    text: "",
  };
}

// 새 연결에 '연결 순서' order 를 매긴다(list·render 타깃, 이미 있으면 그대로) — 저장 전에 매겨야 아래 레거시 이행(freeze)이
//  새 연결까지 옛 y 순으로 되돌리지 않는다(코덱스 2차 리뷰 P1). 순번 = 그 타깃의 기존 최대 order + 1(없으면 기존 연결 개수),
//  같은 묶음 안에서는 배열 순서대로 이어 매긴다. 연결을 만드는 모든 경로(addEdges·connectSelected)가 이걸 거친다.
export function withCollectorOrder(
  existing: SceneEdge[],
  additions: SceneEdge[],
  cardsById: Map<string, SceneCard>,
): SceneEdge[] {
  const next = new Map<string, number>();
  const nextSeq = (toId: string): number => {
    let seq = next.get(toId);
    if (seq == null) {
      let max = -1;
      let count = 0;
      for (const e of existing)
        if (e.to === toId) {
          count++;
          if (e.order != null && e.order > max) max = e.order;
        }
      seq = Math.max(max + 1, count);
    }
    next.set(toId, seq + 1);
    return seq;
  };
  return additions.map((e) => {
    if (e.order != null) return e;
    const kind = cardsById.get(e.to)?.kind;
    if (kind !== "list" && kind !== "render") return e;
    return { ...e, order: nextSeq(e.to) };
  });
}

// ── 레거시 이행: 수집기 순서 고정 ──────────────────────────────────────────
// 2026-09-09 부터 list·render 의 항목 순서가 '연결한 순서'(엣지 배열 순서)로 바뀌었다. 그 전 저장분은 edge.order 없이
//  소스 카드 y→x 로 정렬해 보여 줬고, 생성 카드 refs(@image 번호)도 그 순서로 모였다. 그대로 두면 리스트 번호·텍스트의
//  @image 썸네일은 연결 순서로 바뀌는데 실제 제출 refs 는 옛 순서라 어긋난다(코덱스 리뷰 P1). 그래서 씬을 열 때 한 번,
//  order 가 하나라도 빠진 수집기의 들어오는 연결 전부에 '그때 보이던 순서'(order→y→x→배열)를 order 로 박아 고정한다.
//  전부 order 가 있으면 원본 배열을 그대로 돌려준다(참조 동일 = 변경 없음). 무선 input 은 실제 소스의 y 로 본다.
//  소스 카드가 사라진 연결은 뒤에 붙여 순번을 매긴다(다음 로드에 또 이행하지 않게).
export function freezeLegacyCollectorOrder(cards: SceneCard[], edges: SceneEdge[]): SceneEdge[] {
  const cardsById = new Map(cards.map((c) => [c.id, c] as const));
  const resolvedFrom = new Map(resolvePortEdges(cardsById, edges).map((e) => [e.id, e.from] as const));
  const orderById = new Map<string, number>();
  for (const [toId, incoming] of buildIncomingEdgeIndex(edges)) {
    const kind = cardsById.get(toId)?.kind;
    if (kind !== "list" && kind !== "render") continue;
    if (incoming.every((e) => e.order != null)) continue;
    const withCard: { e: SceneEdge; c: SceneCard }[] = [];
    const dangling: SceneEdge[] = [];
    for (const e of incoming) {
      const c = cardsById.get(resolvedFrom.get(e.id) ?? e.from);
      if (c) withCard.push({ e, c });
      else dangling.push(e);
    }
    let seq = 0;
    for (const x of sortByOrder(withCard)) orderById.set(x.e.id, seq++);
    for (const e of dangling) orderById.set(e.id, seq++);
  }
  if (!orderById.size) return edges;
  return edges.map((e) => (orderById.has(e.id) ? { ...e, order: orderById.get(e.id) } : e));
}

export function collectListInputs(
  listId: string,
  cardsById: Map<string, SceneCard>,
  edges: SceneEdge[],
  overlay?: ComfyOutputsById,
  seen: Set<string> = new Set(),
): ListInputs {
  return collectListInputsIndexed(listId, cardsById, edges, overlay, seen);
}

// View 노드가 표시할 생성 카드 id 목록(순서 보존, 중복 제거). generation 직접 연결 + generation-list 를
// 통해 들어온 것까지 펼친다. text/model/ref 나 text-list 는 무시(View 는 미디어 전용).
export function collectViewGenCardIds(
  viewId: string,
  cardsById: Map<string, SceneCard>,
  edges: SceneEdge[],
): string[] {
  return [...new Set(collectViewGenItems(viewId, cardsById, edges).map((c) => c.id))];
}

/** View 가 재생할 항목 — collectViewGenCardIds 와 같은 순서, 리스트에서 개별로 펼친 카드는 결과마다(listGenItems). 같은 결과는 한 번. */
export function collectViewGenItems(
  viewId: string,
  cardsById: Map<string, SceneCard>,
  edges: SceneEdge[],
  genData?: Record<string, { deleted?: boolean }>,
  isGone?: (id: string) => boolean,
): SceneCard[] {
  const srcs = edges
    .filter((e) => e.to === viewId)
    .map((e) => cardsById.get(e.from))
    .filter((c): c is SceneCard => !!c)
    .sort((a, b) => (a.y !== b.y ? a.y - b.y : a.x - b.x));
  const out: SceneCard[] = [];
  const seen = new Set<string>();
  const push = (c?: SceneCard) => {
    const key = c && `${c.id}#${c.genId ?? ""}`;
    if (c && key && !seen.has(key)) { seen.add(key); out.push(c); }
  };
  for (const c of srcs) {
    // comfy 직접 연결은 여기서 넣지 않는다 — 소비처(buildViewClips)가 comfyOutputMedia 로 따로 담아 중복 방지.
    //  단 list 경유 comfy 는 아래 generationCardIds 로 들어온다(그건 comfySrcs 가 안 잡으므로 중복 아님).
    if (c.kind === "generation") push(c);
    else if (c.kind === "list") {
      const li = collectListInputs(c.id, cardsById, edges);
      if (li.kind === "generation") listGenItems(li, cardsById, genData, isGone).forEach(push);
    } else if (c.kind === "render") {
      // 렌더 노드도 리스트처럼 그 안의 생성 카드들을 펼쳐 넘긴다.
      collectRenderGenCardIds(c.id, cardsById, edges).forEach((id) => push(cardsById.get(id)));
    }
  }
  return out;
}

// 렌더(배치) 노드에 연결된 생성 카드 id들(edge.order→연결 순, 중복 제거). 생성 카드만 — 리스트/텍스트 등은 무시.
// 소스가 input(무선)이면 호출부에서 resolvePortEdges 로 실제 소스로 해석된 엣지를 넘겨준다.
// order 우선이라 렌더 노드 안에서 드래그로 순서 변경(reorderList)한 결과가 표시에 반영된다.
export function collectRenderGenCardIds(
  renderId: string,
  cardsById: Map<string, SceneCard>,
  edges: SceneEdge[],
): string[] {
  const items = edges
    .filter((e) => e.to === renderId)
    .map((e) => ({ e, c: cardsById.get(e.from) }))
    // 생성 카드 + Comfy 노드(출력을 생성물로 저장해 genIds 를 가진 것) — 둘 다 렌더에 '생성물'로 쌓인다.
    .filter(
      (x): x is { e: SceneEdge; c: SceneCard } =>
        x.c?.kind === "generation" ||
        (x.c?.kind === "comfy" && !!(x.c.genIds?.length || x.c.genId)),
    );
  const out: string[] = [];
  for (const s of sortByConnectionOrder(items)) if (!out.includes(s.c.id)) out.push(s.c.id);
  return out;
}

// ── 실행 오케스트레이션 계획(순수) ──────────────────────────────────────────
// 생성/렌더를 실행할 때, 상류 comfy 노드를 먼저 실행해야 한다(연결 순서). 실행 대상(comfy + 생성)을
// 모으고 의존관계로 위상정렬한 계획을 만든다. comfy 가 먼저, 같은 단계면 y→x(위→아래·왼→오).

export type SceneExecKind = "comfy" | "generation";
export interface SceneExecStep {
  id: string;
  kind: SceneExecKind;
  dependsOn: string[]; // 이 노드가 의존하는 상류 comfy id들(직접 의존)
}
export interface SceneExecutionPlan {
  steps: SceneExecStep[]; // 위상정렬된 실행 순서
  comfyIds: string[]; // 실행할 comfy id(순서)
  generationIds: string[]; // 생성할 생성카드 id(순서)
  skippedByCycle: string[]; // 사이클로 실행 불가한 노드
}

// 실행 계획의 의미만 비교한다. 카드 위치에 따른 동순위 실행 순서가 바뀌어도 같은 계획으로 보고,
// 실제 대상·종류·Comfy 의존관계·사이클 제외 대상이 달라졌을 때만 이전 실행을 폐기한다.
export function sameSceneExecutionPlan(
  left: SceneExecutionPlan,
  right: SceneExecutionPlan,
): boolean {
  const sorted = (items: readonly string[]) => [...items].sort();
  const stepSignatures = (plan: SceneExecutionPlan) =>
    plan.steps
      .map((step) => `${step.id}\u0000${step.kind}\u0000${sorted(step.dependsOn).join("\u0001")}`)
      .sort();
  const sameStrings = (a: readonly string[], b: readonly string[]) =>
    a.length === b.length && a.every((item, index) => item === b[index]);

  return (
    sameStrings(sorted(left.comfyIds), sorted(right.comfyIds)) &&
    sameStrings(sorted(left.generationIds), sorted(right.generationIds)) &&
    sameStrings(sorted(left.skippedByCycle), sorted(right.skippedByCycle)) &&
    sameStrings(stepSignatures(left), stepSignatures(right))
  );
}

// comfy 의존 추적 시 '통과' 노드 — 이들을 지나 상류 comfy 를 찾는다(text/list 로 comfy 출력이 전달됨).
const _PASSTHROUGH: SceneCardKind[] = ["text", "list"];

// nodeId 의 '가장 가까운 상류 comfy' 집합 — 통과 노드는 지나 재귀, comfy 를 만나면 멈춘다.
// (레퍼런스·모델·생성 등은 comfy 실행 의존이 아니므로 통과하지 않는다 — comfy 입력은 실행 시점에 gather.)
function nearestUpstreamComfy(
  nodeId: string,
  cardsById: Map<string, SceneCard>,
  edges: SceneEdge[],
  seen: Set<string> = new Set(),
): Set<string> {
  const result = new Set<string>();
  for (const e of edges.filter((x) => x.to === nodeId)) {
    const src = cardsById.get(e.from);
    if (!src) continue;
    if (src.kind === "comfy") result.add(src.id);
    else if (_PASSTHROUGH.includes(src.kind) && !seen.has(src.id)) {
      seen.add(src.id);
      for (const c of nearestUpstreamComfy(src.id, cardsById, edges, seen)) result.add(c);
    }
  }
  return result;
}

export function buildExecutionPlan(
  targetGenIds: string[],
  directComfyIds: string[],
  cardsById: Map<string, SceneCard>,
  edges: SceneEdge[],
): SceneExecutionPlan {
  const kindOf = new Map<string, SceneExecKind>();
  for (const id of targetGenIds) if (cardsById.get(id)?.kind === "generation") kindOf.set(id, "generation");
  for (const id of directComfyIds) if (cardsById.get(id)?.kind === "comfy") kindOf.set(id, "comfy");

  // 상류 comfy 를 transitively 모으고 각 노드의 직접 의존을 기록.
  const deps = new Map<string, Set<string>>();
  const stack = [...kindOf.keys()];
  const visited = new Set<string>();
  while (stack.length) {
    const id = stack.pop() as string;
    if (visited.has(id)) continue;
    visited.add(id);
    const upc = nearestUpstreamComfy(id, cardsById, edges);
    deps.set(id, upc);
    for (const c of upc) {
      if (!kindOf.has(c)) kindOf.set(c, "comfy");
      if (!visited.has(c)) stack.push(c);
    }
  }

  // Kahn 위상정렬 — comfy 먼저, 같은 단계면 y→x.
  const indeg = new Map<string, number>();
  const dependents = new Map<string, string[]>();
  for (const id of kindOf.keys()) {
    indeg.set(id, 0);
    dependents.set(id, []);
  }
  for (const [id, ds] of deps)
    for (const d of ds)
      if (kindOf.has(d)) {
        indeg.set(id, (indeg.get(id) || 0) + 1);
        dependents.get(d)?.push(id);
      }
  // 생성카드끼리 tie 는 호출부가 준 순서(렌더 행의 edge.order 반영)를 우선 보존, 그 다음 y→x.
  const genOrder = new Map(targetGenIds.map((id, i) => [id, i] as const));
  const cmp = (a: string, b: string): number => {
    const ka = kindOf.get(a);
    const kb = kindOf.get(b);
    if (ka !== kb) return ka === "comfy" ? -1 : 1; // comfy 먼저
    if (ka === "generation") {
      const oa = genOrder.get(a);
      const ob = genOrder.get(b);
      if (oa != null && ob != null && oa !== ob) return oa - ob;
    }
    const ca = cardsById.get(a);
    const cb = cardsById.get(b);
    if (!ca || !cb) return 0;
    return ca.y !== cb.y ? ca.y - cb.y : ca.x - cb.x;
  };
  const ready = [...kindOf.keys()].filter((id) => (indeg.get(id) || 0) === 0).sort(cmp);
  const order: string[] = [];
  while (ready.length) {
    const id = ready.shift() as string;
    order.push(id);
    for (const dep of dependents.get(id) || []) {
      indeg.set(dep, (indeg.get(dep) || 0) - 1);
      if ((indeg.get(dep) || 0) === 0) ready.push(dep);
    }
    ready.sort(cmp);
  }
  const inOrder = new Set(order);
  const skippedByCycle = [...kindOf.keys()].filter((id) => !inOrder.has(id));
  const steps: SceneExecStep[] = order.map((id) => ({
    id,
    kind: kindOf.get(id) as SceneExecKind,
    dependsOn: [...(deps.get(id) || [])].filter((d) => kindOf.has(d)),
  }));
  return {
    steps,
    comfyIds: order.filter((id) => kindOf.get(id) === "comfy"),
    generationIds: order.filter((id) => kindOf.get(id) === "generation"),
    skippedByCycle,
  };
}

// 단일 생성카드 실행 계획 — 그 카드 + 상류 comfy.
export function buildGenerationExecutionPlan(
  genId: string,
  cardsById: Map<string, SceneCard>,
  edges: SceneEdge[],
): SceneExecutionPlan {
  return buildExecutionPlan(
    [genId],
    [],
    cardsById,
    resolvePortEdges(cardsById, edges),
  );
}

// 렌더 노드 실행 계획 — 현재 체크된 생성카드 + 직접 연결된 comfy + 그 상류 comfy 전부.
// 고수준 경계에서 무선 Input/Output 해석과 unchecked 적용까지 책임져 호출부마다 규칙이 갈리지 않게 한다.
export function buildRenderExecutionPlan(
  renderId: string,
  cardsById: Map<string, SceneCard>,
  edges: SceneEdge[],
): SceneExecutionPlan {
  const render = cardsById.get(renderId);
  if (render?.kind !== "render") return buildExecutionPlan([], [], cardsById, []);
  const resolved = resolvePortEdges(cardsById, edges);
  const unchecked = new Set(render.unchecked || []);
  const genIds = collectRenderGenCardIds(renderId, cardsById, resolved).filter(
    (id) => !unchecked.has(id),
  );
  const directComfy = resolved
    .filter((e) => e.to === renderId)
    .map((e) => cardsById.get(e.from))
    .filter((c): c is SceneCard => c?.kind === "comfy" && !unchecked.has(c.id))
    .map((c) => c.id);
  return buildExecutionPlan(genIds, directComfy, cardsById, resolved);
}

export function isGenerationExecutionPlanCurrent(
  snapshot: SceneExecutionPlan,
  genId: string,
  cardsById: Map<string, SceneCard>,
  edges: SceneEdge[],
): boolean {
  return sameSceneExecutionPlan(
    snapshot,
    buildGenerationExecutionPlan(genId, cardsById, edges),
  );
}

export function isRenderExecutionPlanCurrent(
  snapshot: SceneExecutionPlan,
  renderId: string,
  cardsById: Map<string, SceneCard>,
  edges: SceneEdge[],
): boolean {
  return sameSceneExecutionPlan(
    snapshot,
    buildRenderExecutionPlan(renderId, cardsById, edges),
  );
}

// 생성카드에 연결된 텍스트 입력(text 노드 + text-list)을 순서대로 합친다 — 하단 프롬프트 텍스트로 쓸 값.
//  count>0 이면 '텍스트가 연결됨'(파생 우선). count=0 이면 연결 없음(카드 자체 프롬프트 fallback).
export function collectGenText(
  genId: string,
  cardsById: Map<string, SceneCard>,
  edges: SceneEdge[],
  overlay?: ComfyOutputsById,
): { text: string; count: number } {
  const srcs = edges
    .filter((e) => e.to === genId)
    .map((e) => cardsById.get(e.from))
    .filter((c): c is SceneCard => !!c)
    .sort((a, b) => (a.y !== b.y ? a.y - b.y : a.x - b.x));
  // 텍스트를 제공하는 소스(텍스트 노드·comfy 텍스트 출력·텍스트 리스트)를 순서대로 합친다.
  // effectiveTextOf 가 텍스트 노드의 연결된 텍스트 입력(comfy→텍스트 체인)까지 펼쳐 준다.
  const blocks: string[] = [];
  for (const s of srcs) {
    // 미디어를 만드는 Comfy 를 직접 이으면 결과가 나오기 전에도 그 입력 프롬프트를 이 카드의 글로 쓰지 않는다
    const t = s.kind === "comfy" && comfyDeclaredKinds(s.comfyCfg?.content).media
      ? comfyOutputTexts(s, overlay).join("\n")
      : linkedTextOf(s.id, cardsById, edges, new Set(), overlay);
    if (t.trim()) blocks.push(t);
  }
  return { text: blocks.join("\n"), count: blocks.length };
}

// 생성카드에 연결된 comfy 노드의 '미디어 출력(image/video)'을 레퍼런스로 파생 수집한다(순수·transient).
//  · card.refs 처럼 persist 하지 않는다 — comfy 재실행 때 URL 이 바뀌므로 생성 직전에 최신 comfyCfg.outputs 에서
//    그때그때 읽는다(stale URL 자동 해소). collectGenText 와 같은 파생-시점 철학.
//  · comfy 직접 연결 + list 경유(comfy 를 담은 generation-list)를 모두 처리. comfy 미디어를 입력 ref 로.
//  · 텍스트 출력은 collectGenText 가 프롬프트로 가져가므로 여기선 미디어만. 한 comfy 가 둘 다 내면 프롬프트+ref 로 동시 사용.
export function collectGenRefs(
  genId: string,
  cardsById: Map<string, SceneCard>,
  edges: SceneEdge[],
  overlay?: ComfyOutputsById,
  owners?: Map<SceneRef, string>, // 받으면 참조마다 그것을 낸 Comfy 를 담는다
): SceneRef[] {
  const srcs = edges
    .filter((e) => e.to === genId)
    .map((e) => ({ e, c: cardsById.get(e.from) }))
    .filter(
      (x): x is { e: SceneEdge; c: SceneCard } =>
        x.c?.kind === "comfy" || x.c?.kind === "list" || (!!overlay && x.c?.kind === "render"),
    );
  const out: SceneRef[] = [];
  const seen = new Set<string>();
  const pushComfyMedia = (c: SceneCard) => {
    // 워크플로우가 '텍스트 전용'을 선언하면 미디어 ref 로 붙이지 않는다(stale 미디어 오누출 방지).
    const dk = comfyDeclaredKinds(c.comfyCfg?.content);
    if (dk.text && !dk.media) return;
    for (const m of comfyOutputMedia(c, overlay)) {
      const key = `${c.id}|${m.url}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const ref: SceneRef = {
        file_path: m.url,
        type: m.kind,
        name: c.comfyCfg?.name || "Comfy",
        thumb: m.kind === "image" ? m.url : null,
        source_gen_id: null,
      };
      owners?.set(ref, c.id);
      out.push(ref);
    }
  };
  for (const s of sortByOrder(srcs)) {
    if (s.c.kind === "comfy") {
      if (overlay || !comfyResultCards(s.c).length) pushComfyMedia(s.c); // 저장된 결과는 아래 List 경유와 같이 card.refs 가 담당한다
    } else if (s.c.kind === "render") {
      // 이번 실행 결과라 저장 이력(genIds)과 상관없이 모은다 — 저장된 결과는 card.refs 가 담당한다
      const inputs = edges.filter((e) => e.to === s.c.id).map((e) => ({ e, c: cardsById.get(e.from) }))
        .filter((x): x is { e: SceneEdge; c: SceneCard } => x.c?.kind === "comfy");
      for (const { c } of sortByConnectionOrder(inputs)) pushComfyMedia(c);
    } else {
      // list 경유 — generation-list(와 레퍼런스+생성물로 섞인 레퍼런스 리스트) 안의 comfy 항목만 미디어로 편다(순수 generation
      //  카드·레퍼런스 카드는 다른 경로).
      const li = collectListInputs(s.c.id, cardsById, edges, overlay);
      const items = li.kind === "generation" ? li.generationCardIds : li.kind === "reference" ? li.referenceCardIds : [];
      for (const cid of items) {
        const c = cardsById.get(cid);
        if (c?.kind !== "comfy") continue;
        // 평상시에는 저장된 comfy를 gatherTarget의 SceneRef가 담당한다. 배치 실행 overlay가 있으면
        // 이전 저장 ref가 아니라 이번 복사본 결과를 써야 하므로 저장 이력이 있어도 overlay를 펼친다.
        if (variantIds(c).length > 0 && !overlay) continue;
        pushComfyMedia(c);
      }
    }
  }
  return out;
}

// 생성카드에 연결된 모델 노드의 설정 — 정확히 1개일 때만 유효(복수면 침묵 선택 위험 → null).
export function collectGenModel(
  genId: string,
  cardsById: Map<string, SceneCard>,
  edges: SceneEdge[],
): SceneModelCfg | null {
  const models = edges
    .filter((e) => e.to === genId)
    .map((e) => cardsById.get(e.from))
    .filter((c): c is SceneCard => c?.kind === "model");
  if (models.length !== 1) return null;
  return models[0].modelCfg ?? null;
}

// View 노드가 표시할 텍스트 블록들(순서 보존) — text 노드 직접 연결 + text-list 를 통해 들어온 것.
// 미디어(생성물)와 별개로 수집한다. View 는 생성물이 있으면 재생, 텍스트가 있으면 텍스트를 보여준다.
// comfyPrompt=false — Comfy 는 실제 텍스트 출력만(입력 프롬프트로 대신하지 않음). 입력 개수가 영상을 낸 Comfy 를 텍스트로 또 세지 않게(Jay 2026-12-04).
export function collectViewTexts(
  viewId: string,
  cardsById: Map<string, SceneCard>,
  edges: SceneEdge[],
  comfyPrompt = true,
): string[] {
  const srcs = edges
    .filter((e) => e.to === viewId)
    .map((e) => cardsById.get(e.from))
    .filter((c): c is SceneCard => !!c)
    .sort((a, b) => (a.y !== b.y ? a.y - b.y : a.x - b.x));
  const out: string[] = [];
  for (const c of srcs) {
    // 텍스트 노드·comfy 텍스트 출력·텍스트 리스트 모두 표시(comfy→텍스트 체인 포함).
    const t = !comfyPrompt && c.kind === "comfy" ? comfyOutputTexts(c).join("\n") : effectiveTextOf(c.id, cardsById, edges);
    if (t.trim()) out.push(t);
  }
  return out;
}

// 연결의 역할 판정(순수) — 생성카드 입력 레인·엣지 색의 단일 근거. edge.role 이 명시돼 있으면 그대로,
// 아니면 소스/타깃 kind 로 추론(기존 저장분 하위호환). gen→gen 은 refParents/refs 로 'ref 사용'과 '계보'를 구분.
//  · model 노드 → 'model'(주황)  · text 노드 → 'text'(노랑)  · reference 카드 → 'ref'(파랑)
//  · → list 노드 = 'list'(수집)   · 생성물을 ref 로 사용 → 'ref', 그 외 생성→생성 = 'lineage'
interface EdgeRoleResolutionContext {
  incomingByTarget: IncomingEdgeIndex;
  inputSourceById: Map<string, string | null>;
  listInputsById: Map<string, ListInputs>;
}

function resolveRoleInputSourceId(
  cardId: string,
  cardsById: Map<string, SceneCard>,
  edges: SceneEdge[],
  context: EdgeRoleResolutionContext,
): string | null {
  if (context.inputSourceById.has(cardId)) return context.inputSourceById.get(cardId) ?? null;
  const resolved = resolveInputSourceIdIndexed(
    cardId,
    cardsById,
    edges,
    new Set(),
    context.incomingByTarget,
  );
  context.inputSourceById.set(cardId, resolved);
  return resolved;
}

function collectRoleListInputs(
  listId: string,
  cardsById: Map<string, SceneCard>,
  edges: SceneEdge[],
  context: EdgeRoleResolutionContext,
): ListInputs {
  const cached = context.listInputsById.get(listId);
  if (cached) return cached;
  const collected = collectListInputsIndexed(
    listId,
    cardsById,
    edges,
    undefined,
    new Set(),
    context.incomingByTarget,
  );
  context.listInputsById.set(listId, collected);
  return collected;
}

function resolveEdgeRoleWithContext(
  edge: SceneEdge,
  cardsById: Map<string, SceneCard>,
  refParents: Record<string, string[]>,
  edges?: SceneEdge[],
  context?: EdgeRoleResolutionContext,
): SceneEdgeRole {
  const rawFrom = cardsById.get(edge.from);
  // Set 노드는 명시 role 이 있어도(예전 저장분 "text") 세트 전용 레인으로 — 'Set 은 전용 포트로만'(2026-09-09).
  if (rawFrom?.kind === "set") return "set";
  // 소스가 input(무선)이면 실제 소스 종류로 색을 맞춘다 — 못 풀면 그대로(중립 폴백).
  const fromId =
    rawFrom?.kind === "input" && edges
      ? (context
          ? resolveRoleInputSourceId(edge.from, cardsById, edges, context)
          : resolveInputSourceId(edge.from, cardsById, edges)) ?? edge.from
      : edge.from;
  const from = cardsById.get(fromId);
  if (from?.kind === "set" || (from?.kind === "list" && edges &&
      collectListInputs(from.id, cardsById, resolvePortEdges(cardsById, edges, false)).kind === "set")) return "set";
  const target = cardsById.get(edge.to);
  if (target?.kind === "comfy" && comfyBound(target.comfyCfg) && edge.comfyInput) {
    const port = comfyInputPorts(target.comfyCfg).find(item => item.key === edge.comfyInput);
    if (port) return port.lane;
  }
  // KT 의 칸은 늘 소스 종류로 정한다 — 저장된 role 이 달라도 입력 계산(lib/sceneKt)과 같은 점에 꽂히게.
  if (target?.kind === "kt") return from?.kind === "model" || from?.kind === "text" ? from.kind : "ref";
  if (edge.role) return edge.role;
  const to = cardsById.get(edge.to);
  // 소스 종류를 먼저 본다 — 텍스트→리스트여도 '텍스트'(보라)로. 모델/텍스트/레퍼런스는 소스색 우선.
  // 텍스트 노드 입력: 텍스트를 주는 소스(comfy 텍스트·텍스트 노드·텍스트 리스트)면 텍스트색(보라),
  // 레퍼런스(레퍼런스 카드·생성물·레퍼런스 리스트)면 파랑.
  if (to?.kind === "text") {
    if (from?.kind === "comfy") return comfyResultCards(from).length ? "ref" : "text";
    if (from?.kind === "text") return "text";
    if (from?.kind === "list" && edges)
      return (context
        ? collectRoleListInputs(from.id, cardsById, edges, context)
        : collectListInputs(from.id, cardsById, edges)
      ).kind === "text"
        ? "text"
        : "ref";
    return "ref"; // reference·generation → 레퍼런스(파랑)
  }
  if (from?.kind === "model") return "model";
  if (from?.kind === "text") return "text";
  if (from?.kind === "comfy") {
    // 출력을 '내 작업' 생성물로 저장한 comfy(genIds 보유)는 생성물색(lineage) — 생성카드처럼 취급·렌더.
    if (from.genIds?.length || from.genId) return "lineage";
    // ★워크플로우가 '선언한' 출력으로 색 결정 — 실행 전에도 정확하고, 이전 워크플로우의 stale 런타임 출력에
    //  속지 않는다. 미디어 출력이 있으면 ref(파랑), 텍스트 전용이면 text(보라). 둘 다면 ref 우선(텍스트는
    //  프롬프트에서 확인). 선언을 못 읽으면 런타임 출력으로 폴백.
    const dk = comfyDeclaredKinds(from.comfyCfg?.content);
    if (dk.media || dk.text) return dk.media ? "ref" : "text";
    return comfyOutputMedia(from).length > 0 ? "ref" : "text";
  }
  if (from?.kind === "reference" || (from?.kind === "kt" && to?.kind !== "list")) return "ref";
  // render(완료 렌더물) → 생성/컨피 카드 = 레퍼런스(파랑). render 는 미디어만 담으므로 그 외 대상은 폴백.
  if (from?.kind === "render" && (to?.kind === "generation" || to?.kind === "comfy")) return "ref";
  // 리스트의 출력색은 그 리스트가 모은 종류를 따른다(edges 필요): 텍스트리스트=텍스트(보라), 레퍼런스리스트=레퍼런스(파랑).
  if (from?.kind === "list" && edges) {
    const lk = (context
      ? collectRoleListInputs(from.id, cardsById, edges, context)
      : collectListInputs(from.id, cardsById, edges)
    ).kind;
    if (lk === "text") return "text";
    if (lk === "reference") return "ref";
    // 생성물(미디어)을 모은 리스트가 생성/컨피 카드로 들어가면 레퍼런스(파랑). 리스트→리스트 수집(아래 "list")은 그대로 둔다.
    if ((lk === "generation" || lk === "mixed") && (to?.kind === "generation" || to?.kind === "comfy"))
      return "ref";
  }
  if (to?.kind === "list") return "list"; // 생성물 → 리스트 수집
  if (from?.kind === "generation" && to) {
    const srcGens = variantIds(from);
    const byRefs = (to.refs || []).some((r) => r.source_gen_id && srcGens.includes(r.source_gen_id));
    const byHistory = variantIds(to).some((b) => (ownEntry(refParents, b) || []).some((p) => srcGens.includes(p)));
    return byRefs || byHistory ? "ref" : "lineage";
  }
  return "lineage";
}

export function resolveEdgeRole(
  edge: SceneEdge,
  cardsById: Map<string, SceneCard>,
  refParents: Record<string, string[]>,
  edges?: SceneEdge[],
): SceneEdgeRole {
  return resolveEdgeRoleWithContext(edge, cardsById, refParents, edges);
}

// 화면 렌더용 일괄 판정. 들어오는 엣지 인덱스와 input/list 해석 결과를 그래프 전체에서 공유해,
// 카드 이동 중 엣지마다 같은 전체 그래프를 되풀이해 읽는 비용을 없앤다.
export function resolveEdgeRoles(
  edges: SceneEdge[],
  cardsById: Map<string, SceneCard>,
  refParents: Record<string, string[]>,
): Map<string, SceneEdgeRole> {
  const context: EdgeRoleResolutionContext = {
    incomingByTarget: buildIncomingEdgeIndex(edges),
    inputSourceById: new Map(),
    listInputsById: new Map(),
  };
  const roles = new Map<string, SceneEdgeRole>();
  for (const edge of edges)
    roles.set(edge.id, resolveEdgeRoleWithContext(edge, cardsById, refParents, edges, context));
  return roles;
}

// 베지어 연결선 path(d) — 양 끝점 좌표만으로. 중간 제어점은 x 중앙.
export function edgePathXY(x1: number, y1: number, x2: number, y2: number): string {
  const mx = (x1 + x2) / 2;
  return `M ${x1} ${y1} C ${mx} ${y1}, ${mx} ${y2}, ${x2} ${y2}`;
}

// 한 점에 선이 여럿 모이는 쪽 — 점 바로 앞 이만큼은 곧은 한 줄로 합쳐 들어간다(Jay 2026-10-29, 목업 28px 의 1/3).
export const EDGE_MERGE = 28 / 3;
// edgePathXY 와 같은 곡선이되, 모이는 쪽(출발 mergeStart·도착 mergeEnd)은 끝점 앞 EDGE_MERGE 를 곧은 줄로 둔다.
//  출력 점은 카드 오른쪽, 입력 점은 왼쪽이라 곧은 줄은 늘 바깥(출력 +x · 입력 −x)으로 뻗는다.
export function edgePathMerged(x1: number, y1: number, x2: number, y2: number, mergeStart: boolean, mergeEnd: boolean): string {
  const sx = mergeStart ? x1 + EDGE_MERGE : x1;
  const ex = mergeEnd ? x2 - EDGE_MERGE : x2;
  const mx = (sx + ex) / 2;
  return `M ${x1} ${y1}` + (mergeStart ? ` L ${sx} ${y1}` : "") + ` C ${mx} ${y1}, ${mx} ${y2}, ${ex} ${y2}` + (mergeEnd ? ` L ${x2} ${y2}` : "");
}

export interface EdgeGeometryBox { l: number; t: number; r: number; b: number }
export interface EdgeGeometryPath { id: string; from: string; to: string; d: string }
export interface EdgeGeometryLine extends EdgeGeometryPath {
  invalid?: boolean;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  m1: boolean;
  m2: boolean;
  box: EdgeGeometryBox;
}
export interface EdgeGroupBridge {
  id: string;
  from: string;
  to: string;
  a: { x: number; y: number };
  b: { x: number; y: number };
  role?: SceneEdgeRole;
  ref: boolean;
  refg: boolean;
}
export type EdgeLane = "model" | "ref" | "text" | "set";
export interface EdgeGeometryInput {
  // Unified only: renew for content, measured size, ports or transform changes; same key compares endpoint x/y/w/h.
  cacheKey?: object;
  transformPoint?: (card: SceneCard, point: { x: number; y: number }) => { x: number; y: number };
  edges: readonly SceneEdge[];
  cardsById: ReadonlyMap<string, SceneCard>;
  cardSize: (card: SceneCard) => { w: number; h: number };
  laneDelta: (lane: EdgeLane, card: SceneCard) => number;
  edgeRoles: ReadonlyMap<string, SceneEdgeRole>;
  inEdges: ReadonlyMap<string, readonly SceneEdge[]>;
  inEdgesLaned: ReadonlyMap<string, readonly SceneEdge[]>;
  outEdges: ReadonlyMap<string, readonly SceneEdge[]>;
  bridgeEdges?: readonly Pick<SceneEdge, "id" | "from" | "to">[];
  groupBridges?: readonly EdgeGroupBridge[];
  portGap?: number;
  comfyMetadata?: typeof comfyMetadataFor;
}
export interface EdgeGeometry {
  edges: EdgeGeometryLine[];
  bridges: EdgeGeometryPath[];
  groupBridges: (EdgeGroupBridge & { d: string })[];
  cullEdgeBoxes: EdgeGeometryBox[];
}

const geometryInputs = new WeakMap<EdgeGeometry, EdgeGeometryInput>();
const geometryBoundCounts = new WeakMap<EdgeGeometry, Map<string, number>>();
export function buildEdgeGeometry(input: EdgeGeometryInput, previous?: EdgeGeometry): EdgeGeometry {
  const before = previous && geometryInputs.get(previous);
  const reuse = !!input.cacheKey && before?.cacheKey === input.cacheKey;
  const oldLines = reuse ? new Map(previous!.edges.map(line => [line.id, line])) : undefined;
  const oldBridges = reuse ? new Map(previous!.bridges.map(line => [line.id, line])) : undefined;
  const samePlace = (id: string) => {
    const a = input.cardsById.get(id), b = before?.cardsById.get(id);
    return !!a && !!b && a.x === b.x && a.y === b.y && a.w === b.w && a.h === b.h;
  };
  const transform = input.transformPoint ?? ((_card, point) => point);
  const { cardsById, cardSize, laneDelta, edgeRoles, inEdges, inEdgesLaned, outEdges, portGap = 24 } = input;
  const edges: EdgeGeometryLine[] = [];
  const cachedCounts = reuse && before.edges === input.edges && before.edgeRoles === input.edgeRoles ? geometryBoundCounts.get(previous!) : undefined;
  const boundCounts = cachedCounts ?? new Map<string, number>();
  if (!cachedCounts) for (const edge of input.edges) {
    const key = JSON.stringify([edge.to, edgeRoles.get(edge.id) === "set" ? COMFY_SET_PLACEHOLDER : edge.comfyInput ?? ""]);
    boundCounts.set(key, (boundCounts.get(key) || 0) + 1);
  }
  for (const e of input.edges) {
    const a = cardsById.get(e.from), b = cardsById.get(e.to);
    if (!a || !b) continue;
    const old = oldLines?.get(e.id);
    if (old && old.from === e.from && old.to === e.to && samePlace(e.from) && samePlace(e.to)) { edges.push(old); continue; }
    const role = edgeRoles.get(e.id) || "ref";
    const lane: EdgeLane = role === "model" ? "model" : role === "text" ? "text" : role === "set" ? "set" : "ref";
    const laned = b.kind === "generation" || b.kind === "comfy" || b.kind === "kt";
    const as = cardSize(a), bs = cardSize(b);
    const { x: x1, y: y1 } = transform(a, { x: Math.round(a.x + as.w + portGap), y: Math.round(a.y + as.h / 2) });
    const bound = b.kind === "comfy" && comfyBound(b.comfyCfg);
    const inputKey = role === "set" ? COMFY_SET_PLACEHOLDER : e.comfyInput ?? "";
    const metadata = input.comfyMetadata?.(b.comfyCfg?.content);
    const port = bound ? comfyInputPorts(b.comfyCfg, metadata).find(item => item.key === inputKey) : undefined;
    const invalid = bound && (!port || port.enabled === false);
    const { x: x2, y: y2 } = transform(b, { x: Math.round(b.x - portGap), y: Math.round(b.y + bs.h * 0.5 + (bound || (b.kind === "comfy" && lane === "set") ? comfyPortDelta(b, inputKey, metadata) : laned ? laneDelta(lane, b) : 0)) });
    const fanList = laned ? inEdgesLaned.get(b.id + ":" + lane) : inEdges.get(b.id);
    const m1 = (outEdges.get(a.id)?.length ?? 0) > 1, m2 = bound
      ? (boundCounts.get(JSON.stringify([b.id, inputKey])) || 0) > 1 : (fanList?.length ?? 0) > 1;
    edges.push({ id: e.id, from: e.from, to: e.to, x1, y1, x2, y2, m1, m2, ...(invalid ? { invalid: true } : {}),
      d: edgePathMerged(x1, y1, x2, y2, m1, m2),
      box: { l: Math.min(x1, x2), t: Math.min(y1, y2), r: Math.max(x1, x2), b: Math.max(y1, y2) } });
  }
  const bridges: EdgeGeometryPath[] = [];
  for (const e of input.bridgeEdges ?? []) {
    const a = cardsById.get(e.from), b = cardsById.get(e.to);
    if (!a || !b) continue;
    const old = oldBridges?.get(e.id);
    if (old && old.from === e.from && old.to === e.to && samePlace(e.from) && samePlace(e.to)) { bridges.push(old); continue; }
    const as = cardSize(a), bs = cardSize(b);
    const p = transform(a, { x: a.x + as.w, y: a.y + as.h / 2 }), q = transform(b, { x: b.x, y: b.y + bs.h / 2 });
    bridges.push({ id: e.id, from: e.from, to: e.to, d: edgePathXY(p.x, p.y, q.x, q.y) });
  }
  const oldGroups = reuse ? new Map(previous!.groupBridges.map(line => [line.id, line])) : undefined;
  const result = { edges, bridges,
    groupBridges: (input.groupBridges ?? []).map(gb => {
      const old = oldGroups?.get(gb.id);
      return old && old.from === gb.from && old.to === gb.to && old.role === gb.role && old.ref === gb.ref && old.refg === gb.refg
        && old.a.x === gb.a.x && old.a.y === gb.a.y && old.b.x === gb.b.x && old.b.y === gb.b.y
        ? old : { ...gb, d: edgePathXY(gb.a.x, gb.a.y, gb.b.x, gb.b.y) };
    }), cullEdgeBoxes: edges.map(e => e.box) };
  if (input.cacheKey) { geometryInputs.set(result, input); geometryBoundCounts.set(result, boundCounts); }
  return result;
}

// 무선 짝은 선택에 따라 달라져 일반선 위치의 메모를 무효화하지 않도록 따로 계산한다.
export function buildWireTraceGeometry(
  pairs: readonly (readonly [string, string])[],
  cardsById: ReadonlyMap<string, SceneCard>,
  cardSize: (card: SceneCard) => { w: number; h: number },
): EdgeGeometryPath[] {
  return pairs.flatMap(([from, to]) => {
    const a = cardsById.get(from), b = cardsById.get(to);
    const d = a && b ? wireTracePath({ x: a.x, y: a.y, ...cardSize(a) }, { x: b.x, y: b.y, ...cardSize(b) }) : "";
    return d ? [{ id: "trace:" + to, from, to, d }] : [];
  });
}

export function edgeBoxOutside(box: EdgeGeometryBox, view: EdgeGeometryBox | null): boolean {
  return !!view && (box.r < view.l || box.l > view.r || box.b < view.t || box.t > view.b);
}

export interface EdgeClassState {
  invalid?: boolean;
  role?: SceneEdgeRole;
  ref: boolean;
  refg: boolean;
  active: boolean;
  pending?: boolean;
  cut?: boolean;
}
export function edgeClassName({ role, ref, refg, active, pending, cut, invalid }: EdgeClassState): string {
  const color = role === "model" ? " model" : role === "text" ? " text" : role === "set" ? " set" :
    ref ? " ref" : refg ? " refg" : role === "ref" ? " ref" : "";
  return "scene-edge" + (active ? color + " onsel" : " idle") + (pending ? " pending" : "") + (cut ? " cut" : "") + (invalid ? " invalid" : "");
}

// 무선 짝 표시(Jay 2026-10-29) — INPUT 하나를 고르면 그 INPUT 이 고른 OUTPUT, OUTPUT 하나를 고르면 그 OUTPUT 을 고른 INPUT 들.
//  [고른 카드 id, 짝 카드 id] 목록(화살촉은 짝 쪽). 채널을 안 골랐거나 고른 OUTPUT 이 사라졌으면 없음.
export function wireTracePairs(
  selectedId: string,
  cards: readonly SceneCard[],
  cardsById: Map<string, SceneCard>,
): [string, string][] {
  const card = cardsById.get(selectedId);
  if (card?.kind === "input")
    return card.channel && cardsById.get(card.channel)?.kind === "output" ? [[card.id, card.channel]] : [];
  if (card?.kind === "output")
    return cards.filter((c) => c.kind === "input" && c.channel === card.id).map((c) => [card.id, c.id]);
  return [];
}

// INPUT 출력 목록의 무리(Jay 2026-10-29) — 그 OUTPUT 이 받는 것이 생성 카드로 들어갈 때의 칸. 선 색·생성 카드 칸과 같은
//  판정(resolveEdgeRole)을 가상의 생성 카드로 물어 본다. 받는 것이 없거나 못 푸는 INPUT 이면 none.
export type InputPickGroup = "model" | "ref" | "text" | "none";
const pickGroupOfRole = (role: SceneEdgeRole): InputPickGroup =>
  role === "model" ? "model" : role === "text" ? "text" : "ref";
export function outputPickGroup(
  outputId: string,
  cardsById: Map<string, SceneCard>,
  edges: SceneEdge[],
): InputPickGroup {
  const ins = edges
    .filter((e) => e.to === outputId)
    .map((e) => ({ e, c: cardsById.get(e.from) }))
    .filter((x): x is { e: SceneEdge; c: SceneCard } => !!x.c);
  if (!ins.length) return "none";
  const src = sortByOrder(ins)[0].c; // INPUT 이 실제로 쓰는 대표 소스(resolveInputSourceId 와 같은 순서)
  if (src.kind === "input" && !resolveInputSourceId(src.id, cardsById, edges)) return "none";
  const probe: SceneCard = { id: "\u0000pick-probe", kind: "generation", x: 0, y: 0 };
  const map = new Map(cardsById).set(probe.id, probe);
  return pickGroupOfRole(resolveEdgeRole({ id: probe.id, from: src.id, to: probe.id }, map, {}, edges));
}

// 이 INPUT 이 생성 카드의 어느 칸에 이어져 있나 — 출력 목록을 그 무리로만 거른다. 생성 카드에 안 이었으면 빈 집합(거르지 않음).
//  출력을 못 푸는 INPUT 의 선은 놓은 칸(role)이 있을 때만 센다(없으면 칸을 알 수 없다).
export function inputPickLanes(
  inputId: string,
  cardsById: Map<string, SceneCard>,
  edges: SceneEdge[],
): Set<InputPickGroup> {
  const resolved = !!resolveInputSourceId(inputId, cardsById, edges);
  const lanes = new Set<InputPickGroup>();
  for (const e of edges) {
    if (e.from !== inputId || cardsById.get(e.to)?.kind !== "generation") continue;
    if (!resolved && !e.role) continue;
    lanes.add(pickGroupOfRole(resolveEdgeRole(e, cardsById, {}, edges)));
  }
  return lanes;
}

type TraceRect = { x: number; y: number; w: number; h: number };
type TraceView = { l: number; t: number; r: number; b: number };

// 짝 화살표 path — 두 카드 가운데를 잇는 선을 각 카드 테두리에서 gap 만큼 밖에서 시작·끝낸다(카드가 선 위에 그려져 화살촉이
//  가려지지 않게). 선 길이의 15% 만큼 휘어 실제 연결선(가로 베지어)과 구분된다. 두 카드가 겹쳐 그릴 자리가 없으면 "".
export function wireTracePath(a: TraceRect, b: TraceRect, gap = 6): string {
  const ax = a.x + a.w / 2, ay = a.y + a.h / 2, bx = b.x + b.w / 2, by = b.y + b.h / 2;
  const len = Math.hypot(bx - ax, by - ay);
  if (!len) return "";
  const ux = (bx - ax) / len, uy = (by - ay) / len;
  const toBorder = (r: TraceRect) => Math.min(ux ? r.w / 2 / Math.abs(ux) : Infinity, uy ? r.h / 2 / Math.abs(uy) : Infinity);
  const from = toBorder(a) + gap, to = toBorder(b) + gap;
  if (from + to >= len) return "";
  const sx = ax + ux * from, sy = ay + uy * from, ex = bx - ux * to, ey = by - uy * to;
  const bend = (len - from - to) * 0.15;
  const cx = (sx + ex) / 2 - uy * bend, cy = (sy + ey) / 2 + ux * bend;
  const n = (v: number) => Math.round(v * 10) / 10;
  return `M ${n(sx)} ${n(sy)} Q ${n(cx)} ${n(cy)} ${n(ex)} ${n(ey)}`;
}

// 카드가 지금 보이는 캔버스 영역 밖인가 — 조금이라도 걸치면 안이다.
export function rectOutsideView(r: TraceRect, v: TraceView): boolean {
  return r.x + r.w < v.l || r.x > v.r || r.y + r.h < v.t || r.y > v.b;
}

// 화면 가운데에서 본 카드 쪽 방향 글자(8방향) — 화면 밖 꼬리표에 쓴다.
export function viewDirectionArrow(r: TraceRect, v: TraceView): string {
  const angle = Math.atan2(r.y + r.h / 2 - (v.t + v.b) / 2, r.x + r.w / 2 - (v.l + v.r) / 2); // 화면 좌표라 아래가 +y
  return ["←", "↖", "↑", "↗", "→", "↘", "↓", "↙", "←"][Math.round(angle / (Math.PI / 4)) + 4];
}

// 한 포트에 연결이 여러 개면 세로로 펼쳐(fan-out) 끝점이 겹치지 않게 — 선마다 오프셋. 연결 1개면 0(정중앙).
export function fanOffset(list: SceneEdge[] | undefined, id: string, fan: number): number {
  if (!list || list.length < 2) return 0;
  const i = list.findIndex((x) => x.id === id);
  return (i - (list.length - 1) / 2) * fan;
}

// 숨긴(회색) 카드를 건너뛰어 보이는 '앞 카드 → 뒤 카드'로 회색 점선 우회선을 만든다(중간에 숨김이 있다는 표시).
// ★반복 순서 보존: cards 순서로 출발, edges 순서로 인접, FIFO queue.shift() — bridgeEdges 결과 순서가 여기에 달려 있다.
export function computeBridgeEdges(
  cards: SceneCard[],
  edges: SceneEdge[],
  hiddenIds: Set<string>,
): { id: string; from: string; to: string }[] {
  const bridgeEdges: { id: string; from: string; to: string }[] = [];
  if (!hiddenIds.size) return bridgeEdges;
  const outAdj = new Map<string, string[]>();
  for (const e of edges) {
    const arr = outAdj.get(e.from);
    if (arr) arr.push(e.to);
    else outAdj.set(e.from, [e.to]);
  }
  const made = new Set<string>();
  for (const v of cards) {
    if (hiddenIds.has(v.id)) continue; // 보이는 노드에서만 출발
    const visited = new Set<string>();
    const queue: { id: string; viaHidden: boolean }[] = (outAdj.get(v.id) || []).map((id) => ({
      id,
      viaHidden: false,
    }));
    while (queue.length) {
      const { id, viaHidden } = queue.shift()!;
      if (visited.has(id)) continue;
      visited.add(id);
      if (hiddenIds.has(id)) {
        for (const t of outAdj.get(id) || []) queue.push({ id: t, viaHidden: true });
      } else if (viaHidden && id !== v.id) {
        // 숨김을 1개 이상 지나 도달한 '다른' 보이는 노드 = 우회선 대상(사이클로 자기 자신 복귀는 제외)
        const key = v.id + ">" + id;
        if (!made.has(key)) {
          made.add(key);
          bridgeEdges.push({ id: "bridge:" + key, from: v.id, to: id });
        }
      }
    }
  }
  return bridgeEdges;
}

// 연결 종류 판정 — 카드 종류가 아니라 실제 데이터 기준. 전체 edges 대상(없는 카드만 skip).
//  · refCardEdgeIds: 레퍼런스 카드 → 생성(파란 점선)
//  · genRefEdgeIds : 생성물을 레퍼런스로 사용 → 초록 점선. (1) 씬 로컬 refs 의 source_gen_id, 또는
//    (2) 백엔드 history(refParents)로 소스를 레퍼런스 부모로 실제 사용. 그 외 생성→생성은 계보(초록 실선).
export function classifyEdges(
  edges: SceneEdge[],
  cardsById: Map<string, SceneCard>,
  refParents: Record<string, string[]>,
): { refCardEdgeIds: Set<string>; genRefEdgeIds: Set<string> } {
  const refCardEdgeIds = new Set<string>();
  const genRefEdgeIds = new Set<string>();
  for (const e of edges) {
    const from = cardsById.get(e.from);
    const to = cardsById.get(e.to);
    if (!from || !to) continue;
    if (from.kind === "reference") {
      refCardEdgeIds.add(e.id);
      continue;
    }
    const srcGens = variantIds(from);
    if (!srcGens.length) continue;
    const byRefs = (to.refs || []).some((r) => r.source_gen_id && srcGens.includes(r.source_gen_id));
    const byHistory = variantIds(to).some((b) => (ownEntry(refParents, b) || []).some((p) => srcGens.includes(p)));
    if (byRefs || byHistory) genRefEdgeIds.add(e.id);
  }
  return { refCardEdgeIds, genRefEdgeIds };
}
