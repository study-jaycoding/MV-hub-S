import { useEscapeClose } from "../../../lib/useEscapeClose";
import { useOutsideMouseDown } from "../../../lib/useOutsideMouseDown";
import { comfyRoleBindings, comfyPhysicalInputKeys } from "../../../lib/comfyWorkflow";
// Comfy 노드 카드 본문 — SceneBoard 렌더 분할(R2, 최대 분기). 셸은 부모 소유, Fragment 만 반환.
//  ★파라미터 입력 포커스 주의: 모듈 최상단 선언(타입 안정) — 타이핑 중 리렌더에도 input 이 리마운트
//   되지 않아 포커스 유지. 저장은 setComfyParam(defer)→blur 시 flushPending 확정(기존 동작 그대로).
//  HistoryBoardNode(memo)는 GenerationCard 와 동일하게 hist 번들의 안정 참조를 개별로 풀어 전달.
import { ownEntry } from "../../../lib/ownEntry";
import { comfyApi } from '../../../lib/comfyApi';
import { cacheComfyDisplayMetadata, comfyDisplayFor, comfyDisplayMetadataFor, comfyDisplayChoices, comfyDisplayNotice, comfyDisplayNoticeText, subscribeComfyDisplay, comfyDisplayRevision } from '../../../lib/comfyDisplayMetadata';
import { comfyChangedKeys, comfyFileValues, comfyMediaSlotCounts, comfyMetadataScope, subscribeComfyMetadata, comfyMetadataRevision, parseComfyWorkflow, type ComfyWorkflowGraph } from "../../../lib/comfyWorkflow";
import { overLimitItems } from "../../../lib/spotlightPromptConfig";
import { useT } from "../../../lib/i18n";
import { Fragment, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type React from "react";
import type { SceneCard, SceneEdge } from "../../../lib/scenes";
import { LastViewedBadge } from "../LastViewedBadge";
import { cardBatch, shownVariantCount } from "../../../lib/scenes";
import type { Generation, PreviewTarget } from "../../../types";
import type { WorkspaceCommandOperation, WorkspaceCommandTarget } from "../../../lib/workspaceCommand";
import {
  comfyDeclaredKinds,
  comfyOutputMedia,
  comfyTextKeys,
  comfyBound,
  incomingTextOf,
  comfyInputPorts,
  comfyPortDelta,
  resolvePortEdges,
} from "../../../lib/sceneEdges";
import { comfyMediaAssignment, driveTextParams, hasTextConnection, sameComfyParamValues } from "../../../lib/sceneComfyInputs";
import { isComfyRunning } from "../../../lib/sceneComfyRunningStore";
import { copyText, flashMsg } from "../../../lib/flash";
import { displayThumb, hideBrokenImg, showLoadedImg } from "../../../lib/media";
import { HistoryBoardNode } from "../../history/HistoryBoardNode";
import { StepIcon } from "../../common/ViewIcons";
import { RefOverLine } from "../../common/RefOverLine";
import { MediaThumbnail } from "../../MediaThumbnail";
import { TagEditor } from "../../TagEditor";
import comfyLogo from "../../../assets/comfy-logo.svg";
import type { HistPass } from "./GenerationCard";

// 안정 참조 no-op — HistoryBoardNode(memo) 무효화 방지(코덱스 P2). GenerationCard 와 동일 원칙.
const NOOP = () => {};

// 카드 입력 칩 아이콘(24 격자 선 그림) — 그림·글은 캔버스 노드 아이콘(SceneNodeIcon reference·text)과 같은 모양
const CHIP_ICON = {
  image: "M5.5 4h13A2.5 2.5 0 0 1 21 6.5v11a2.5 2.5 0 0 1-2.5 2.5h-13A2.5 2.5 0 0 1 3 17.5v-11A2.5 2.5 0 0 1 5.5 4zM21 15.5l-4.8-4.8L6 20M8.5 7.9a1.6 1.6 0 1 0 0 3.2 1.6 1.6 0 0 0 0-3.2z",
  video: "M3 6.5h12v11H3zM15 10.5l6-3.5v10l-6-3.5",
  audio: "M4 9.5h4l5-4v13l-5-4H4zM17 9a4.5 4.5 0 0 1 0 6",
  text: "M4 8V5h16v3M12 5v14M8.5 19h7",
  changed: "M4 20h4L19 9l-4-4L4 16zM13.5 6.5l4 4",
} as const;
const ChipIcon = ({ d }: { d: string }) => <svg viewBox="0 0 24 24" aria-hidden="true"><path d={d} /></svg>;

/** '대기' 자리의 워크플로 미니 그림(Jay 11-27 시안 B → '고정형') — 같은 크기 상자를 연결 순서대로 왼쪽(입력) → 오른쪽(출력) 칸에 놓는다.
 *  값 칸 수·안쪽에서 옮긴 자리와 무관하고 연결이 바뀔 때만 바뀐다. 출력 노드(연결을 받고 넘기지 않음)만 시안처럼 조금 크게·라임 테두리. 보기 전용. */
/** 실패 상세 창의 '노드' 줄 — 오류 원문의 "<종류> <번호>:" 중 이 워크플로에 실제로 있는 노드만(모르면 빈 목록 = 줄 없음). */
function comfyErrorNodes(error: string, graph: ComfyWorkflowGraph): string[] {
  const byId = new Map(graph.nodes.map(node => [node.id, node.classType]));
  const found = new Set<string>();
  for (const match of error.matchAll(/\b([A-Za-z_][\w.]*)\s+(\d+)\s*:/g)) if (byId.get(match[2]) === match[1]) found.add(`#${match[2]} ${match[1]}`);
  return [...found];
}
const MINI_GRAPH_NODE_LIMIT = 300; // shortcut: 이보다 크면 '대기' 글자 그대로 — 큰 워크플로 그림이 필요해지면 노드를 묶어 그린다
const MINI = { w: 34, h: 16, outW: 44, outH: 36, gapX: 46, gapY: 8, pad: 4 };
function comfyMiniGraph(graph: ComfyWorkflowGraph) {
  if (!graph.drawable || !graph.nodes.length || graph.nodes.length > MINI_GRAPH_NODE_LIMIT) return null;
  const ids = graph.nodes.map(node => node.id), known = new Set(ids);
  const links = graph.links.filter(link => link.from !== link.to && known.has(link.from) && known.has(link.to));
  const feeds = new Set(links.map(link => link.from)), fed = new Set(links.map(link => link.to));
  // 칸 = 앞에서 오는 가장 긴 연결 길이(순환이 있어도 노드 수만큼만 돈다)
  const column = new Map(ids.map(id => [id, 0]));
  for (let pass = 0; pass < ids.length; pass++) {
    let changed = false;
    for (const link of links) if (column.get(link.to)! < column.get(link.from)! + 1) { column.set(link.to, column.get(link.from)! + 1); changed = true; }
    if (!changed) break;
  }
  const columns: string[][] = [];
  for (const id of ids) (columns[column.get(id)!] ??= []).push(id);
  const size = (id: string) => fed.has(id) && !feeds.has(id) ? { w: MINI.outW, h: MINI.outH, out: true } : { w: MINI.w, h: MINI.h, out: false };
  const heightOf = (col: string[]) => col.reduce((sum, id) => sum + size(id).h, 0) + MINI.gapY * (col.length - 1);
  const tallest = Math.max(...columns.map(col => col ? heightOf(col) : 0));
  const nodes: { id: string; x: number; y: number; w: number; h: number; out: boolean }[] = [];
  let x = MINI.pad;
  for (const col of columns) {
    if (!col) continue;
    let y = MINI.pad + (tallest - heightOf(col)) / 2; // 칸마다 세로 가운데
    const colW = Math.max(...col.map(id => size(id).w));
    for (const id of col) { const s = size(id); nodes.push({ id, x, y, ...s }); y += s.h + MINI.gapY; }
    x += colW + MINI.gapX;
  }
  const byId = new Map(nodes.map(node => [node.id, node]));
  const paths = links.map(link => {
    const a = byId.get(link.from)!, b = byId.get(link.to)!;
    const x1 = a.x + a.w, y1 = a.y + a.h / 2, x2 = b.x, y2 = b.y + b.h / 2, bend = Math.max(12, Math.abs(x2 - x1) / 2);
    return `M${x1} ${y1}C${x1 + bend} ${y1} ${x2 - bend} ${y2} ${x2} ${y2}`;
  });
  // 출력 노드 오른쪽으로 나가는 짧은 선(시안처럼 '결과가 나감')
  const tails = nodes.filter(node => node.out).map(node => `M${node.x + node.w} ${node.y + node.h / 2}h${MINI.gapX / 3}`);
  const width = x - MINI.gapX + MINI.gapX / 3 + MINI.pad;
  return { viewBox: `0 0 ${width} ${tallest + MINI.pad * 2}`, nodes, links: paths, tails };
}

/** 친 글이 '정확히 담을 수 없는 정수'인가 — 2^53 을 넘는 정수는 `Number()` 가 **다른 수로 바꾼다**(9007199254740993 → …992). 그대로 넘기면
 *  친 것과 다른 seed 가 저장돼 그 값으로 실행된다(조작 규칙 49). 소수는 원래 근사라 보지 않는다. */
const inexactInteger = (text: string): boolean => {
  const n = Number(text);
  return text.trim() !== "" && Number.isInteger(n) && !Number.isSafeInteger(n);
};

/** 숫자 파라미터 칸 — 치는 동안은 친 글자를 그대로 든다(조작 규칙 43). 전엔 바뀔 때마다 `Number()` 로 바꿔 넘겨, 칸을 지우면 곧바로
 *  0 이 저장되고(빈 글 → 0) 그 0 이 칸에 되써져 '-' 로 시작하는 수를 칠 수 없었다. 수로 읽히는 동안만 값을 넘기고, 수가 아닌 채로
 *  벗어나면 앞의 값으로 돌아간다. 모듈 최상단 선언이라 치는 중에 다시 올라가지 않는다(초점 유지 — 위 머리 주석). */
export function ComfyNumberInput({ value, onChange, onBlur, label }: { value: number | null; onChange: (next: number) => void; onBlur: () => void; label?: string }) {
  const [draft, setDraft] = useState<string | null>(null); // null = 치는 중이 아니다 — 저장된 값을 보인다
  return (
    <input
      type="number"
      aria-label={label}
      value={draft ?? (value == null ? "" : String(value))}
      onMouseDown={(e) => e.stopPropagation()}
      onChange={(e) => {
        const text = e.target.value;
        setDraft(text);
        if (text.trim() !== "" && Number.isFinite(Number(text)) && !inexactInteger(text)) onChange(Number(text));
      }}
      onBlur={() => {
        // 정확히 담을 수 없는 큰 정수는 받지 않았다(위) — 말없이 앞 값으로 돌아가면 넣은 줄 안다
        if (draft !== null && inexactInteger(draft)) flashMsg(`이 칸은 ${Number.MAX_SAFE_INTEGER} 까지의 정수만 정확히 다룹니다 — 값을 바꾸지 않았습니다.`);
        setDraft(null);
        onBlur();
      }}
    />
  );
}

export function ComfyCard({
  card,
  sel,
  fill,
  width,
  runningLocal,
  runtimeRunning,
  runningScope,
  loadingWorkflow,
  laneDelta,
  getNodePreview,
  lastViewed,
  graph,
  hist,
  tagEdit,
  actions,
}: {
  card: SceneCard;
  sel: boolean;
  fill: boolean;
  width: number; // widthOf(card)
  runningLocal: boolean; // 부모 메모리 실행 집합(runningComfyIds)에 있는지
  runtimeRunning?: boolean; // 영속 묶음이 있으면 옛 창의 메모리 표식보다 우선한다.
  runningScope: string; // 다른 창의 실행을 맞춰 볼 계정·씬(comfyRunningScope)
  loadingWorkflow: boolean; // 워크플로를 읽는 중(JSON 놓기·↻ — SceneBoard 의 comfyBusy): 본문 위에 덮개, ↻·실행 잠금
  laneDelta: (lane: "model" | "ref" | "text", card: SceneCard) => number; // 카드별 레인 목록·높이로 대칭 배치(SceneBoard 소유)
  getNodePreview: (cardId: string) => (p: PreviewTarget) => void;
  lastViewed?: boolean; // 이 씬에서 마지막으로 크게 열어본 카드인가(생성 카드와 같은 판정)
  graph: {
    cards: SceneCard[];
    cardsById: Map<string, SceneCard>;
    edges: SceneEdge[];
    refParents: Record<string, string[]>;
    genData: Record<string, Generation>;
    missingIds: Set<string>; // 서버가 '없음'으로 돌려준 결과(휴지통) — 결과 수에서 뺀다(scenes.shownVariantCount)
  };
  hist: HistPass;
  tagEdit: {
    cardId: string | null; // tagEditCardId
    nodeGenId: string | null; // tagEditNodeGenId
    enabled: boolean; // onSetTags 존재
    hasAutoTags: boolean;
    autoTagOptions: string[];
    applyCardTags: (gen: Generation, next: string[]) => void;
    applyCardAutoTags: (gen: Generation, next: string[]) => void;
    applyCardWorkspace?: (
      gen: Generation,
      operation: WorkspaceCommandOperation,
      workspace: WorkspaceCommandTarget,
    ) => Promise<boolean>; // ## 모드 #+/#- — 라이브러리 카드와 동일한 워크스페이스 변경
    close: () => void;
  };
  actions: {
    applyComfyApi: (cardId: string, file: File) => Promise<boolean>; // 파일째 넘긴다 — 순번을 읽기 전에 잡는다(SceneBoard)
    exportComfy?: (cardId: string) => void;
    pickComfyFile: (cardId: string) => void;
    enterComfy: (cardId: string) => void;
    setComfyModalId: (cardId: string | null) => void;
    refreshComfy: (cardId: string) => Promise<void>;
    setComfyParam: (cardId: string, key: string, value: string | number | boolean) => void;
    flushPending: () => void;
    runComfy: (cardId: string) => Promise<boolean>;
    setCardMenu: (cardId: string | null) => void;
    setCardBatch: (cardId: string, n: number) => void;
    onOutPortDown: (e: React.MouseEvent, cardId: string) => void;
    onResizeDown: (e: React.MouseEvent, cardId: string) => void;
    requestFit: (cardId: string) => void; // 본문이 넘친 만큼 카드를 늘린다(줄이지 않음) — SceneBoard
  };
}) {
  // 언어를 바꾼 즉시 상태 문구가 다시 그려지도록 구독한다(번역 자체는 generationDisplay).
  const t = useT();
  const [exportMenu, setExportMenu] = useState(false);
  const exportButton = useRef<HTMLButtonElement>(null);
  const exportMenuRoot = useRef<HTMLDivElement>(null);
  useOutsideMouseDown(exportMenuRoot, () => setExportMenu(false), exportMenu, undefined, true);
  useEscapeClose(() => { setExportMenu(false); exportButton.current?.focus({ preventScroll: true }); }, exportMenu);
  const { cards, cardsById, edges, refParents, genData, missingIds } = graph;
  const resultCount = shownVariantCount(card, genData, (id) => missingIds.has(id)); // 휴지통 결과는 뺀다(생성 카드 배지와 같은 수)
  // Comfy 노드 — ComfyUI 워크플로우를 얹어 단독 실행. 더블클릭=안쪽 그래프 보기.
  const cfg = card.comfyCfg;
  const metadataRevision = useSyncExternalStore(subscribeComfyMetadata, comfyMetadataRevision);
  const displayRevision = useSyncExternalStore(subscribeComfyDisplay, comfyDisplayRevision);
  const metadataScope = comfyMetadataScope();
  const bound = comfyBound(cfg);
  const displayMetadata = useMemo(() => comfyDisplayMetadataFor(cfg?.content), [cfg?.content, metadataRevision, displayRevision, metadataScope]);
  const boundText = useMemo(() => bound ? driveTextParams(card.id, cfg?.paramValues ?? {}, cfg?.params, cards, edges, refParents, undefined, displayMetadata) : {},
    [bound, card.id, cfg, cards, edges, refParents, displayMetadata]);
  const displayCfgRef = useRef<{ source: typeof cfg; cfg: typeof cfg }>({ source: undefined, cfg: undefined });
  const displayCfg = useMemo(() => {
    if (!cfg || !bound || sameComfyParamValues(cfg.paramValues, boundText)) return cfg;
    const previous = displayCfgRef.current;
    if (previous.source === cfg && sameComfyParamValues(previous.cfg?.paramValues, boundText)) return previous.cfg;
    const next = { ...cfg, paramValues: boundText };
    displayCfgRef.current = { source: cfg, cfg: next };
    return next;
  }, [cfg, bound, boundText]);
  const inputPorts = useMemo(() => comfyInputPorts(displayCfg, displayMetadata), [displayCfg, displayMetadata]);
  const st = cfg?.status;
  // 실행 중 판정 — 모듈 store(탭 전환 생존) 이거나 status 이거나 메모리 running 집합.
  //  배치/오케 경로는 status 를 persist 안 하므로 store(#2)·메모리로 유지된다.
  const isRunning = runtimeRunning ?? (isComfyRunning(card.id, runningScope) || runningLocal || st === "running");
  // 실행 시작·결과가 생기는 순간 본문(로고·결과 150px)이 다 보이게 카드를 늘린다(Jay 11-27 '밑으로 내려가 보인다').
  //  첫 그림은 건너뛴다 — 씬을 열기만 해서 높이가 바뀌어 저장되면 안 된다.
  const fitRepId = card.genId || card.genIds?.[card.genIds.length - 1] || "";
  const fitKey = [isRunning ? "run" : "", st === "failed" ? "fail" : "", fitRepId, fitRepId && ownEntry(genData, fitRepId) ? "loaded" : "", cfg?.outputs?.length ?? 0, cfg?.output?.url ? 1 : 0].join("|");
  const lastFitKey = useRef(fitKey);
  useEffect(() => {
    if (lastFitKey.current === fitKey) return;
    lastFitKey.current = fitKey;
    actions.requestFit(card.id);
  }, [fitKey, card.id, actions]);
  const displayChoices = comfyDisplayChoices(cfg?.content ?? '', cfg?.paramValues);
  const metadataNotice = comfyDisplayNoticeText(comfyDisplayNotice(cfg?.content ?? ''));
  const params = (cfg?.params || []).filter(param => !comfyRoleBindings(cfg) || cfg.paramExposed?.includes(param.key))
    .map(param => ({ ...param, choices: displayChoices.get(param.key) ?? param.choices }));
  const promptPorts = inputPorts.filter(port => port.type === "text" && port.enabled !== false);
  const workflow = useMemo(() => parseComfyWorkflow(cfg?.content || ""), [cfg?.content]);
  const miniGraph = useMemo(() => comfyMiniGraph(workflow), [workflow]);
  const assignment = useMemo(() => comfyMediaAssignment(card.id, cards.map(item => item.id === card.id ? { ...item, comfyCfg: displayCfg } : item), edges, genData, undefined, false, displayMetadata),
    [card.id, cards, edges, genData, displayCfg, displayMetadata]);
  const inputCount = assignment.rows.length + (comfyRoleBindings(cfg) ? promptPorts.length : 0);
  const hasControls = params.length > 0 || inputCount > 0 || assignment.extras.length > 0;
  const fileValues = useMemo(() => comfyFileValues(workflow), [workflow]);
  const values = { ...fileValues, ...cfg?.paramValues };
  const changedCount = comfyChangedKeys(workflow, cfg?.paramValues, comfyRoleBindings(cfg) ? [...(cfg.paramExposed || []), ...Object.keys(cfg.inputRoles || {})] : cfg?.paramExposed).length;
  const stop = (e: React.SyntheticEvent) => e.stopPropagation();
  // '파라미터 보기' 창(Jay 11-26 시안 · 11-27) — 올리면 잠깐(0.15초 뒤 뜸 · 벗어나면 0.3초 뒤 닫힘 · 창 안에 초점이 있으면
  //  안 닫힘), 머리줄 ⚙ 를 누르면 고정. ⚙ 의 라임 표시는 고정했을 때만(Jay 11-27). 열림은 화면 상태라 저장·되돌리기에 안 들어간다.
  const [paramsPop, setParamsPop] = useState<"closed" | "hover" | "pinned">("closed");
  useEffect(() => {
    const content = cfg?.content;
    if (paramsPop === 'closed' || !content || comfyDisplayFor(content)) return;
    let current = true;
    void comfyApi.parse(content).then(result => {
      if (current && metadataScope === comfyMetadataScope()) cacheComfyDisplayMetadata(content, result);
    }).catch(() => {});
    return () => { current = false; };
  }, [cfg?.content, paramsPop, metadataScope]);
  const popRef = useRef<HTMLDivElement>(null);
  const popTimer = useRef<number | undefined>(undefined);
  const popHover = useRef(false);
  useEffect(() => () => window.clearTimeout(popTimer.current), []);
  const popIn = () => {
    popHover.current = true;
    window.clearTimeout(popTimer.current);
    popTimer.current = window.setTimeout(() => setParamsPop((state) => state === "closed" ? "hover" : state), 150);
  };
  const popOut = () => {
    popHover.current = false;
    window.clearTimeout(popTimer.current);
    popTimer.current = window.setTimeout(() => setParamsPop((state) =>
      state === "hover" && !popRef.current?.contains(document.activeElement) ? "closed" : state), 300);
  };
  const togglePin = () => { window.clearTimeout(popTimer.current); setParamsPop((state) => state === "pinned" ? "closed" : "pinned"); };
  const popOpen = hasControls && paramsPop !== "closed";
  // 실패 상세 창(Jay 11-27 — New 카드처럼 빨간 판 + '상세 정보'). 화면 상태라 저장·되돌리기에 안 들어가고, 실패가 아니게 되면 닫는다.
  const [failInfo, setFailInfo] = useState(false);
  const failOpen = failInfo && st === "failed" && !!cfg?.error;
  useEffect(() => { if (st !== "failed") setFailInfo(false); }, [st]);
  // 텍스트가 '연결'돼 있으면(내용 유무 무관) 노출된 text 파라미터 입력칸을 비활성화하고, 연결된
  //  텍스트(라이브)를 표시한다. 실행 시 그 값이 자동 주입된다(내가 텍스트 노드에 적으면 그대로 반영).
  // 이 워크플로가 받을 수 있는 '텍스트 입력' 필드(Text Multiline 등) — 연결 무관. model·resolution 등
  //  설정 파라미터는 문자열이어도 제외(실행/프롬프트와 동일 판정). 텍스트 입력 포트도 이게 있을 때만 표시.
  const textDriveTargets = useMemo(
    () => comfyTextKeys(cfg),
    [cfg],
  );
  const hasTextParam = textDriveTargets.size > 0;
  // 텍스트가 '연결'되면 그 필드만 비활성+연결텍스트 표시. model·resolution 은 평소처럼 편집 가능.
  const textConnected = useMemo(
    () => hasTextConnection(card.id, cardsById, edges, refParents),
    [card.id, cardsById, edges, refParents],
  );
  const drivenKeys = bound ? new Set(resolvePortEdges(cardsById, edges, true, content => content === cfg?.content ? displayMetadata : undefined)
    .filter(edge => edge.to === card.id && inputPorts.some(port => port.type === 'text' && port.enabled !== false && port.key === edge.comfyInput))
    .flatMap(edge => comfyPhysicalInputKeys(cfg!, edge.comfyInput!))) : textConnected
    ? textDriveTargets
    : new Set<string>();
  const textDriven = drivenKeys.size > 0;
  const linkedText = useMemo(
    () => (textDriven ? incomingTextOf(card.id, cardsById, edges) : ""),
    [textDriven, card.id, cardsById, edges],
  );
  // 출력 포트 색 = 워크플로우가 선언한 출력 종류(resolveEdgeRole 과 동일 규칙): 미디어=파랑(ref),
  //  텍스트 전용=보라(text). 선언을 못 읽으면 런타임 출력으로 폴백.
  //  ★출력을 '내 작업' 생성물로 저장한 노드(genIds 보유)는 생성물색(lane 없음=기본, 생성카드와 동일).
  const odk = useMemo(() => comfyDeclaredKinds(cfg?.content), [cfg?.content]);
  const inputMediaCounts = useMemo(() => {
    if (bound) return assignment.counts;
    const counts = { image: 0, video: 0, audio: 0 };
    for (const media of assignment.media) {
      if (media.type === "image") counts.image += 1;
      else if (media.type === "video") counts.video += 1;
    }
    return counts;
  }, [bound, assignment]);
  // 연결한 그림·영상이 워크플로 입력 칸보다 많으면 막대 밑에 한 줄(넘칠 때만, Jay 11-27) — 서버가 같은 규칙으로 실행을 거절한다
  const mediaOver = useMemo(
    () => {
      const { image, video } = comfyMediaSlotCounts(workflow);
      return bound ? assignment.over : cfg?.content ? overLimitItems(inputMediaCounts, { image, video }) : null;
    },
    [bound, assignment, cfg?.content, inputMediaCounts, workflow],
  );
  const hasSavedGen = !!(card.genIds?.length || card.genId);
  const outLane = hasSavedGen
    ? ""
    : odk.media || odk.text
      ? odk.media ? "ref" : "text"
      : comfyOutputMedia(card).length > 0 ? "ref" : cfg?.outputs?.length ? "text" : "";
  return (
    <>
      <div className="scene-card-hd comfy scene-card-hd-float">Comfy</div>
      {/* API 는 카드 밖 오른쪽 위(Jay 11-27 시안) — 빈 카드면 불러오기, 불러온 카드면 교체. 늘 보인다. */}
      <button
        className="scene-comfynode-apiout"
        title={cfg?.content ? "다른 API(.json)로 교체" : "ComfyUI Export(API) .json 불러오기"}
        onMouseDown={stop}
        onClick={(e) => {
          e.stopPropagation();
          actions.pickComfyFile(card.id);
        }}
      >
        📂 API
      </button>
      {cfg?.content && actions.exportComfy && <div className="comfy-export-menu" ref={exportMenuRoot} onMouseDown={stop}>
        <button ref={exportButton} aria-label={t("Comfy 메뉴")} aria-haspopup="menu" aria-expanded={exportMenu} onClick={e => { e.stopPropagation(); setExportMenu(!exportMenu); }}>⋯</button>
        {exportMenu && <div role="menu"><button role="menuitem" onClick={e => { e.stopPropagation(); exportButton.current?.focus({ preventScroll: true }); setExportMenu(false); actions.exportComfy?.(card.id); }}>ComfyUI Export</button></div>}
      </div>}
      <div className="scene-card-inner scene-comfynode" style={comfyRoleBindings(cfg) ? { minHeight: 64 + (inputPorts.length - 1) * 28 } : undefined} onMouseEnter={hasControls ? popIn : undefined} onMouseLeave={hasControls ? popOut : undefined}>
        {!cfg?.content ? (
          <div
            className="scene-comfynode-empty"
            title={"ComfyUI 워크플로 넣기\nExport(API) .json 을 끌어 놓거나 불러오기"}
            onDragOver={(e) => e.preventDefault()}
            onDrop={async (e) => {
              const f = e.dataTransfer.files?.[0];
              // .json(워크플로)만 가로챈다 — 이미지·에셋 드롭은 보드로 흘려보내 레퍼런스 카드가 되게.
              if (!f || !/\.json$/i.test(f.name)) return;
              e.preventDefault();
              e.stopPropagation();
              await actions.applyComfyApi(card.id, f);
            }}
          >
            {/* 빈 노드 = 생성 카드의 빈 자리처럼 로고만 흐리게(Jay 2026-10-30 안 B) — 안내는 설명창(title)으로 */}
            <img src={comfyLogo} alt="" className="scene-comfynode-empty-logo" draggable={false} />
            {/* API 단추는 카드 밖 오른쪽 위(Jay 11-27). P 는 API 를 불러온 뒤에 나타난다. */}
          </div>
        ) : (
          <div
            className="scene-comfynode-body"
            // 로드된 노드에도 .json 을 드롭하면 다른 API 로 교체(재파싱 성공 시에만).
            onDragOver={(e) => e.preventDefault()}
            onDrop={async (e) => {
              const f = e.dataTransfer.files?.[0];
              // .json(워크플로)만 가로채 교체 — 이미지·에셋은 보드로 흘려보낸다.
              if (!f || !/\.json$/i.test(f.name)) return;
              e.preventDefault();
              e.stopPropagation();
              await actions.applyComfyApi(card.id, f);
            }}
          >
            <div className="scene-comfynode-name" title={cfg.name || ""}>
              <span className="scene-comfynode-nametext">
                {cfg.name || "workflow"} · {cfg.nodeCount || 0}노드
              </span>
              <span className="scene-comfynode-actions">
                {/* 순서 IN · P · ⚙ · ↻ (Jay 11-26 · 11-27 API 는 카드 밖으로, 그 자리에 파라미터 보기 ⚙) */}
                <button
                  className="scene-comfynode-act" data-comfy-enter="" title="워크플로 안으로 (I)"
                  onMouseDown={stop} onClick={(e) => { e.stopPropagation(); actions.enterComfy(card.id); }}
                >IN</button>
                <button
                  className="scene-comfynode-act"
                  title="파라미터 선택"
                  onMouseDown={stop}
                  onClick={(e) => {
                    e.stopPropagation();
                    actions.setComfyModalId(card.id);
                  }}
                >
                  P
                </button>
                {hasControls && (
                  <button
                    className="scene-comfynode-act scene-comfynode-gear"
                    aria-label={`파라미터 보기 ${params.length} · 입력 ${inputCount}`}
                    aria-expanded={paramsPop !== "closed"}
                    aria-pressed={paramsPop === "pinned"}
                    title="파라미터 보기 — 올리면 잠깐 보이고, 누르면 고정"
                    onMouseDown={stop}
                    onClick={(e) => {
                      e.stopPropagation();
                      togglePin();
                    }}
                  >
                    ⚙
                  </button>
                )}
                <button
                  className={"scene-comfynode-act" + (metadataNotice ? " comfy-metadata-memory" : "")}
                  title={metadataNotice || (loadingWorkflow ? "워크플로 읽는 중" : "현재 워크플로우 다시 읽기\n노드 수 갱신·상태 초기화")}
                  aria-label={metadataNotice || undefined}
                  disabled={loadingWorkflow} // 응답 전의 다시 누름(28회차) — 같은 내용을 두 번 읽는다
                  onMouseDown={stop}
                  onClick={(e) => {
                    e.stopPropagation();
                    void actions.refreshComfy(card.id);
                  }}
                >
                  ↻
                </button>
              </span>
            </div>
            {/* 연결된 입력·안에서 고친 값 = 한 줄 칩(Jay 11-27 시안 B) — 파랑 미디어·보라 글 = 밖 입력점 색, 주황 = 고친 값(누르면 안으로).
                그래프가 그대로면 선택/마퀴 렌더에서 다시 수집하지 않는다. */}
            {inputMediaCounts.image || inputMediaCounts.video || inputMediaCounts.audio || textDriven || changedCount > 0 ? (
              <div className="scene-comfynode-inputs">
                {(["image", "video", "audio"] as const).map(kind => inputMediaCounts[kind] ? <span key={kind} className="scene-comfynode-chip media"
                  title={`${kind === "image" ? "그림" : kind === "video" ? "영상" : "소리"} 입력 ${inputMediaCounts[kind]}개`}><ChipIcon d={CHIP_ICON[kind]} />{inputMediaCounts[kind]}</span> : null)}
                {textDriven && <span className="scene-comfynode-chip text" title={`글 입력 ${drivenKeys.size}칸`}><ChipIcon d={CHIP_ICON.text} />{drivenKeys.size}</span>}
                {changedCount > 0 && <button className="scene-comfynode-chip scene-comfynode-inside-changes" data-comfy-enter onMouseDown={stop}
                  aria-label={`안에서 고친 값 ${changedCount}개`} title={`안에서 고친 값 ${changedCount}개`}
                  onClick={(event) => { event.stopPropagation(); actions.enterComfy(card.id); }}><ChipIcon d={CHIP_ICON.changed} />{changedCount}</button>}
              </div>
            ) : null}
            {(() => {
              // 실행 중이면 미디어 영역을 Comfy 로고로 덮어 '작업 중'을 보인다(이전 결과가 있어도 우선).
              //  하단 상태 웨이브와 별개로, 생성물이 뜨는 자리에 브랜드 로고를 크게 표시.
              if (isRunning)
                return (
                  // 생성 중 = 큰 로고만(Jay 11-27 시안 A — 물결·'생성 중' 글자 없음, 아래 막대 '실행 중' 그대로)
                  <div className="scene-comfynode-outputs running">
                    <div className="scene-comfynode-loading">
                      <img src={comfyLogo} alt="Comfy 작업 중" className="scene-comfynode-loading-logo" draggable={false} />
                    </div>
                  </div>
                );
              // 실행 결과 — 텍스트는 스크롤 박스(+복사). 이미지/영상은 '대표(card.genId)'를
              // 생성카드(HistoryBoardNode)로 보여준다. 대표는 팝업에서 고르거나(setCardVariant)
              // 실행 시 최신으로 갱신 → 대표 선택·색상이 카드에 그대로 반영된다.
              const outs =
                cfg.outputs ||
                (cfg.output?.url ? [{ kind: cfg.output.kind, url: cfg.output.url }] : []);
              const textOuts = outs.filter((o) => o.kind === "text");
              const repId = card.genId || card.genIds?.[card.genIds.length - 1] || null;
              const repGen = repId ? ownEntry(genData, repId) : undefined;
              // 대표 gen 미로드(실행 직후 등)면 현재 실행 미디어를 인라인으로 폴백 표시.
              const mediaFallback = repGen
                ? []
                : outs.filter((o) => (o.kind === "image" || o.kind === "video") && o.url);
              if (!textOuts.length && !repGen && !mediaFallback.length) return null;
              // 본문 안쪽 폭 = 카드 − 20(카드 테두리 --bw 2px×2 + 본문 여백 8px×2) — 전엔 − 24 라 4px 좁고 왼쪽에 붙었다(Jay 11-27)
              const outputNodeW = Math.max(96, width - 20);
              const outputNodeH = 150;
              return (
                <div className="scene-comfynode-outputs">
                  {textOuts.map((o, i) => (
                    <div key={"t" + i} className="scene-comfynode-outtext">
                      <button
                        className="scene-comfynode-copy"
                        title="복사"
                        onMouseDown={stop}
                        onClick={(e) => {
                          e.stopPropagation();
                          void copyText(o.text || "");
                        }}
                      >
                        ⧉
                      </button>
                      <div className="scene-comfynode-outtext-body">{o.text}</div>
                    </div>
                  ))}
                  {repGen ? (
                    <div className="scene-comfynode-genwrap">
                      <HistoryBoardNode
                        generation={repGen}
                        x={0}
                        y={0}
                        width={outputNodeW}
                        height={outputNodeH}
                        isRoot={false}
                        isSelected={sel}
                        onLine={false}
                        offLine={false}
                        fill={fill}
                        disabled={hist.disabledIds.has(repGen.id)}
                        typeFilter={hist.typeFilter}
                        colorFilter={hist.colorFilter}
                        tagFilter={hist.tagFilter}
                        sharedOnly={hist.sharedOnly}
                        reviewFilter={hist.reviewFilter}
                        commentOnly={hist.commentOnly}
                        finalOnly={hist.finalOnly}
                        folderSel={hist.folderSel}
                        sConfirm={hist.sConfirm?.id === repGen.id ? hist.sConfirm : null}
                        mayFinalize={hist.canFinalize ? hist.canFinalize(repGen) : true}
                        onSClick={hist.onSClick}
                        onSConfirmYes={hist.onSConfirmYes}
                        onSConfirmNo={hist.onSConfirmNo}
                        onPreview={getNodePreview(card.id)}
                        onInfo={hist.onInfo || NOOP}
                        onRegenerate={() => {
                          void actions.runComfy(card.id);
                        }}
                        onTag={hist.onTag}
                        onOpenComments={hist.onOpenComments}
                      />
                      {card.id === tagEdit.cardId && tagEdit.nodeGenId === repGen.id && tagEdit.enabled && (
                        <div
                          className="scene-tagpop scene-comfynode-tagpop"
                          onMouseDown={(e) => e.stopPropagation()}
                        >
                          <TagEditor
                            tags={repGen.tags}
                            onChange={(next) => tagEdit.applyCardTags(repGen, next)}
                            onWorkspaceCommand={
                              tagEdit.applyCardWorkspace
                                ? (operation, workspace) =>
                                    tagEdit.applyCardWorkspace!(repGen, operation, workspace)
                                : undefined
                            }
                            currentWorkspaceId={repGen.workspace_id}
                            currentWorkspaceName={repGen.workspace_name}
                            global={
                              tagEdit.hasAutoTags
                                ? {
                                    all: tagEdit.autoTagOptions,
                                    assigned: repGen.auto_tags ?? [],
                                    onChange: (next) => tagEdit.applyCardAutoTags(repGen, next),
                                  }
                                : null
                            }
                            onClose={tagEdit.close}
                          />
                        </div>
                      )}
                    </div>
                  ) : (
                    mediaFallback.map((o, i) => (
                      <div key={"m" + i} className="scene-comfynode-preview">
                        {o.kind === "video" ? (
                          <MediaThumbnail
                            thumb={displayThumb(o.url, 512)}
                            isVideo
                            src={o.url}
                            keep // 씬을 다시 열 때 그림이 늦게 차지 않게(lib/keptThumbs)
                            fallback={<span className="thumb-placeholder" />}
                          />
                        ) : (
                          <img src={o.url} alt="" draggable={false} onError={hideBrokenImg} onLoad={showLoadedImg} />
                        )}
                      </div>
                    ))
                  )}
                </div>
              );
            })()}
            {/* 현재 상태 — 실행 중이면 위 큰 로고만(상태 줄 없음), 아니면 미니 그림(대기) 또는 완료/실패 텍스트. */}
            {isRunning ? null : miniGraph && (!st || st === "idle") && !cfg.outputs?.length && !cfg.output?.url && !card.genId && !card.genIds?.length ? (
              // '대기' 대신 워크플로 미니 그림(Jay 11-27 시안 B · 글씨 없음) — 보기 전용, 카드 끌기·고르기는 그대로
              <svg className="scene-comfynode-mini" viewBox={miniGraph.viewBox} preserveAspectRatio="xMidYMid meet" aria-hidden="true">
                {miniGraph.links.map((d, i) => <path key={i} d={d} vectorEffect="non-scaling-stroke" />)}
                {miniGraph.tails.map((d, i) => <path key={"t" + i} className="tail" d={d} vectorEffect="non-scaling-stroke" />)}
                {miniGraph.nodes.map(node => <rect key={node.id} className={node.out ? "out" : undefined} x={node.x} y={node.y} width={node.w} height={node.h}
                  rx={node.out ? 4 : 3} vectorEffect="non-scaling-stroke" />)}
              </svg>
            ) : st === "failed" ? (
              // 실패 = 생성(New) 카드 실패와 같은 빨간 판(Jay 11-27) — 원인 한 줄(오류 원문 첫 줄, 줄바꿈해 다 보임) + '상세 정보' → 카드 밑 상세 창
              <div className="scene-comfynode-fail" role="status" title={cfg.error || undefined}>
                <span className="warn" aria-hidden="true">⚠</span>
                <span>{t("실패")}</span>
                {cfg.error && <span className="why">{cfg.error.split("\n").map(line => line.trim()).find(Boolean)}</span>}
                {cfg.error && <button className="more" aria-expanded={failOpen} onMouseDown={stop}
                  onClick={(event) => { event.stopPropagation(); setFailInfo(open => !open); }}>상세 정보{failOpen ? " ▴" : ""}</button>}
              </div>
            ) : st === "done" ? null : ( // 완료 = 결과만(밑 '완료' 글자 없음, Jay 11-27)
              <div className={"scene-comfynode-status s-" + (st || "idle")}>{t("대기")}</div>
            )}
          </div>
        )}
        {loadingWorkflow && (
          // 워크플로를 읽는 중(28회차, Jay 결정) — 본문 위의 반투명 덮개. 클릭은 먹지 않는다(styles/scene.css pointer-events:none) — 잠그는 것은 ↻·실행뿐.
          <div className="scene-comfynode-busy" role="status" aria-live="polite">
            <i className="busy-ring lg" aria-hidden="true" />
            <b>워크플로 읽는 중</b>
            <small>노드 정보를 확인합니다 · 최대 30초</small>
          </div>
        )}
      </div>
      {/* 결과 배지 — 이 노드가 만든 생성물이 있으면 카드 위에 떠서 표시. 클릭=변형 팝업으로 모아보기. */}
      {resultCount > 0 && (
        <button
          className="scene-multi-badge scene-multi-badge-comfy"
          title={`이 노드의 생성 결과 ${resultCount}개 모두 보기`}
          onMouseDown={(e) => e.stopPropagation()}
          onClick={(e) => {
            e.stopPropagation();
            actions.setCardMenu(card.id);
          }}
        >
          ▤ {resultCount}
        </button>
      )}
      {cfg?.content && (sel || popOpen || failOpen) && (
        // 카드 밑 묶음(Jay 11-27) — Generate 막대(생성카드처럼 제 크기, 선택 시) 밑에 파라미터 보기 창. 창 넓이 = 막대 넓이.
        //  고르지 않았는데 창이 열려 있으면 보이지 않는 막대(ghost)가 자리·넓이만 잡아, 고를 때 창이 밀리지 않는다.
        <div className="scene-comfynode-below">
        <div className={"scene-cardgen-bar" + (sel ? "" : " ghost")} aria-hidden={sel ? undefined : true} onMouseDown={(e) => e.stopPropagation()}>
          <button
            className="scene-cardgen-step"
            title="배치 줄이기"
            onClick={(e) => {
              e.stopPropagation();
              actions.setCardBatch(card.id, cardBatch(card) - 1);
            }}
          >
            <StepIcon />
          </button>
          <span className="scene-cardgen-n" title="한 번에 생성할 장수(배치)">
            {cardBatch(card)}
          </span>
          <button
            className="scene-cardgen-step"
            title="배치 늘리기"
            onClick={(e) => {
              e.stopPropagation();
              actions.setCardBatch(card.id, cardBatch(card) + 1);
            }}
          >
            <StepIcon plus />
          </button>
          <button
            className="scene-cardgen-go"
            disabled={isRunning || loadingWorkflow} // 읽는 중의 실행은 옛 워크플로로 나간다(28회차)
            onClick={(e) => {
              e.stopPropagation();
              void actions.runComfy(card.id);
            }}
          >
            {isRunning ? "실행 중" : "Generate ▶"}
          </button>
        </div>
        {sel && (assignment.selectionNeeded ? <span className="ref-over-line" role="status">{assignment.overflowReason}</span> : mediaOver && <RefOverLine items={mediaOver} />)}
      {failOpen && (() => {
        // 실패 상세 창(Jay 11-27 시안) — 원인·노드(확인될 때만)·오류 원문(자르지 않고 스크롤)·원문 복사. 단계·시각·대상은 기록에 없어 안 보인다.
        const error = cfg?.error || "";
        const nodes = comfyErrorNodes(error, workflow);
        return (
          <div className="scene-comfynode-pop fail" role="dialog" aria-label="실패 상세" onMouseDown={stop} onDoubleClick={stop}
            onKeyDown={(event) => { if (event.key === "Escape") { event.stopPropagation(); setFailInfo(false); } }}>
            <div className="scene-comfynode-pophd">
              <b>⚠ 실행 실패</b>
              <button onClick={(event) => { event.stopPropagation(); void copyText(error); }}>⧉ 원문 복사</button>
              <button aria-label="실패 상세 닫기" onClick={(event) => { event.stopPropagation(); setFailInfo(false); }}>✕</button>
            </div>
            <div className="scene-comfynode-failrow"><span>원인</span><span>{error.split("\n").map(line => line.trim()).find(Boolean)}</span></div>
            {nodes.length > 0 && <div className="scene-comfynode-failrow"><span>노드</span><span>{nodes.join(" · ")}</span></div>}
            <pre className="scene-comfynode-failraw">{error}</pre>
          </div>
        );
      })()}
      {popOpen && (
        // 파라미터 보기 창 — 값 저장·flush 는 카드 안에 있던 때와 같다.
        <div ref={popRef} className={"scene-comfynode-pop" + (paramsPop === "pinned" ? " pinned" : "")}
          role="dialog" aria-label="파라미터 보기" onMouseEnter={popIn} onMouseLeave={popOut} onMouseDown={stop} onDoubleClick={stop}
          onKeyDown={(event) => { if (event.key === "Escape") { event.stopPropagation(); setParamsPop("closed"); } }}
          onBlur={(event) => {
            if (!event.currentTarget.contains(event.relatedTarget) && !popHover.current) setParamsPop((state) => state === "hover" ? "closed" : state);
          }}>
          <div className="scene-comfynode-pophd">
            <b>파라미터 보기 <small>{params.length} · 입력 {inputCount}</small></b>
            <button aria-pressed={paramsPop === "pinned"} aria-label="파라미터 보기 고정"
              title={paramsPop === "pinned" ? "고정됨 — 누르면 풂" : "고정 — 마우스를 떼도 남음"}
              onClick={(event) => { event.stopPropagation(); togglePin(); }}>⚙</button>
            {paramsPop === "pinned" && (
              <button aria-label="파라미터 보기 닫기" onClick={(event) => { event.stopPropagation(); setParamsPop("closed"); }}>✕</button>
            )}
          </div>
          <div className="scene-comfynode-params">
            {(inputCount > 0 || assignment.extras.length > 0) && <>
              <b>입력</b>
              {assignment.rows.map(row => {
                // 화면엔 원래 이름(label), 없으면 업로드 이름 — 모드 표시 색: 자동 파랑 · 고정 라임 · 파일 그대로 회색(시안 v3)
                const shown = row.item ? row.item.label || row.item.name : row.mode === "고정" ? "입력 준비 필요" : String(fileValues[row.key] ?? "");
                const tone = row.mode === "자동" ? "auto" : row.mode === "고정" ? "pin" : "file";
                return <div key={row.key} className="scene-comfynode-input" data-input-key={row.key}>
                  <span>{row.type === "audio" ? "🔊" : row.type === "video" ? "🎬" : "🖼"} {comfyRoleBindings(cfg)
                    ? inputPorts.find(port => port.lane === "ref" && (cfg.inputBindingVersion !== 3 || port.key === `$ref|${cfg.inputNodeOf?.[row.roleKey]}`))?.name ?? "Ref 1"
                    : parseComfyWorkflow(cfg?.content || "").nodes.find(node => node.id === row.key.split("|")[0])?.title ?? "입력"}</span>
                  <span title={shown}>{shown}</span>
                  <small className={"m-" + tone}>{comfyRoleBindings(cfg) ? "Multimodal" : row.mode}</small>
                </div>;
              })}
              {assignment.extras.map((item, index) => <div key={index} className="scene-comfynode-input excess">
                <span>{item.type === "audio" ? "🔊" : item.type === "video" ? "🎬" : "🖼"} {item.reason || "칸 없음"}</span>
                <span title={item.label || item.name}>{item.label || item.name}</span><small className="m-left">남음</small>
              </div>)}
              {comfyRoleBindings(cfg) && promptPorts.map(port => {
                const shown = comfyPhysicalInputKeys(cfg!, port.key).map(key => String(boundText[key] ?? values[key] ?? "")).join(" · ");
                return <div key={port.key} className="scene-comfynode-input prompt" data-input-key={port.key}>
                  <span>✎ {port.name}</span><span title={shown}>{shown}</span><small>Prompt</small>
                </div>;
              })}
              <b>파라미터</b>
            </>}
            {params.map((p) => {
              const v = values[p.key];
              return (
                <div key={p.key} className="scene-comfynode-param">
                  <label title={p.label}>{p.label}</label>
                  {p.type === "bool" ? (
                    <input
                      type="checkbox"
                      checked={!!v}
                      onMouseDown={stop}
                      onChange={(e) => actions.setComfyParam(card.id, p.key, e.target.checked)}
                      onBlur={() => actions.flushPending()}
                    />
                  ) : p.choices && p.choices.length ? (
                    <select
                      value={String(v ?? "")}
                      onMouseDown={stop}
                      onChange={(e) => {
                        const orig = p.choices?.find((ch) => String(ch) === e.target.value);
                        actions.setComfyParam(card.id, p.key, orig ?? e.target.value);
                      }}
                      onBlur={() => actions.flushPending()}
                    >
                      {!p.choices.some(choice => String(choice) === String(v ?? '')) && <option value={String(v ?? '')}>{String(v ?? '')}</option>}
                      {p.choices.map((ch) => (
                        <option key={String(ch)} value={String(ch)}>
                          {String(ch)}
                        </option>
                      ))}
                    </select>
                  ) : p.type === "number" ? (
                    <ComfyNumberInput
                      value={v == null ? null : (v as number)}
                      onChange={(next) => actions.setComfyParam(card.id, p.key, next)}
                      onBlur={() => actions.flushPending()}
                    />
                  ) : p.type === "text" && drivenKeys.has(p.key) ? (
                    // 텍스트가 연결됨 → 비활성 + 연결된 텍스트 표시(실행 시 이 값이 자동 주입).
                    <input
                      type="text"
                      className="driven"
                      value={bound ? String(boundText[p.key] ?? "") : linkedText}
                      placeholder="연결된 텍스트"
                      disabled
                      title="텍스트가 연결됨 — 연결한 텍스트 노드의 값이 자동 입력됩니다(연결을 끊으면 다시 편집 가능)"
                    />
                  ) : (
                    <input
                      type="text"
                      value={String(v ?? "")}
                      onMouseDown={stop}
                      onChange={(e) => actions.setComfyParam(card.id, p.key, e.target.value)}
                      onBlur={() => actions.flushPending()}
                    />
                  )}
                </div>
              );
            })}
          </div>
        </div>
      )}
        </div>
      )}
      {/* 미디어 입력(레퍼런스/생성물 → LoadImage/LoadVideo)=ref 레인. 텍스트 파라미터가 노출돼 있으면
          text 레인에 텍스트 입력 포트(보라)도 추가 — 둘이 카드 세로 중앙에 대칭(-13·+13)으로 놓인다(laneDelta). */}
      {bound ? inputPorts.map(port => <Fragment key={port.key}><span data-comfy-input={port.key} data-role={port.lane}
        data-comfy-version={cfg?.inputBindingVersion} aria-disabled={port.enabled === false}
        className={`scene-port in lane-${port.lane}`} style={{ top: `calc(50% + ${comfyPortDelta({ ...card, comfyCfg: displayCfg }, port.key, displayMetadata)}px)` }}
        title={port.reason ? `${port.title ?? port.label} — ${port.reason}` : port.title ?? `${port.label} 입력${port.key ? ` · ${port.key}` : ""}`} />
        {comfyRoleBindings(cfg) && <span className={`scene-comfy-input-name${port.named ? " named" : ""}`}
          style={{ top: `calc(50% + ${comfyPortDelta({ ...card, comfyCfg: displayCfg }, port.key, displayMetadata)}px)` }}
          title={port.reason ? `${port.title ?? port.name} — ${port.reason}` : port.title ?? port.name}>{port.name}</span>}
      </Fragment>) : <><span
        className={"scene-port in" + (hasTextParam ? " lane-ref" : "")}
        style={hasTextParam ? { top: `calc(50% + ${laneDelta("ref", card)}px)` } : undefined}
        title={"레퍼런스 입력\n레퍼런스·생성물·리스트를 이으면 종류별로 LoadImage·LoadVideo 에 자동으로 넣는다"}
      />
      {hasTextParam && (
        <span
          className="scene-port in lane-text"
          style={{ top: `calc(50% + ${laneDelta("text", card)}px)` }}
          title={"텍스트 입력\n이으면 노출된 text 파라미터에 자동으로 넣는다(이어진 동안 입력칸 잠김)"}
        />
      )}
      <span className="scene-port in lane-set" data-comfy-input="$set" data-role="set"
        style={{ top: `calc(50% + ${comfyPortDelta(card, "$set", displayMetadata)}px)` }} title="SET 입력" />
      </>}
      <span
        className={"scene-port out" + (outLane ? " lane-" + outLane : "")}
        onMouseDown={(e) => actions.onOutPortDown(e, card.id)}
        title={
          outLane === "text"
            ? "텍스트 출력\n드래그 = 연결"
            : outLane === "ref"
              ? "이미지·영상 출력\n드래그 = 연결"
              : "Comfy 출력\n드래그 = 다른 노드에 연결"
        }
      />
      <span
        className="scene-resize"
        onMouseDown={(e) => actions.onResizeDown(e, card.id)}
        title="드래그 = 크기 조절"
      />
      {/* 마지막으로 크게 열어본 카드 — 저장은 getNodePreview 로 같이 되므로 표시도 같아야 한다 */}
      {lastViewed && <LastViewedBadge />}
    </>
  );
}
