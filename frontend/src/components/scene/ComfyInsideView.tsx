import { comfyNodeBindings } from "../../lib/comfyWorkflow";
import { comfyRoleBindings, comfyInputNodesError, comfyDisplayInputNodes, comfyInputNodeName, comfyInputNodeNamed, comfyInputNameHasInvalidChars, comfyPromptKeys } from "../../lib/comfyWorkflow";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type CSSProperties, type MutableRefObject } from "react";
import { backgroundBlockCount, isTypingTarget, useKeyOwner, useModalFocus } from "../../lib/keyGate";
import { ownEntry } from "../../lib/ownEntry";
import {
  COMFY_HEADER_HEIGHT, COMFY_ROW_HEIGHT, COMFY_INPUT_NODE, comfyContentKey, comfySavedLayout, comfyPositionedNodes, comfyMultiline, comfyLayoutShape, comfyOutputs, comfyTypeColor,
  comfyCutStatus, comfyCutGraph, comfyCuttableKeys, comfyInactiveSources, comfyChangedKeys, comfyUnappliedValueKeys, comfyDisplayOrder, comfyIsSocket, comfyEditableValue, comfyMediaInput, comfyOptionType, comfyValueLabel, layoutComfyWorkflow, parseComfyWorkflow, type ComfyMetadata, type ComfyInputRole,
} from "../../lib/comfyWorkflow";
import { COMFY_DYNAMIC_INPUTS_FEATURE, hubHasFeature, subscribeHubFeatures } from "../../lib/hubFeatures";
import { ComfyNumberInput } from "./cards/ComfyCard";
import type { ComfyMetadataStatus, ComfyParamCandidate } from "../../lib/comfyApi";
import { comfyMetadataMessage } from '../../lib/comfyDisplayMetadata';
import type { SceneComfyCfg } from "../../lib/scenes";
import { comfyMultimodalCandidates, comfyTextDriveKeys, comfyTextKeys, comfyLegacyRoleConfig } from "../../lib/sceneEdges";
import { useT } from '../../lib/i18n';

type Value = string | number | boolean;
const EMPTY_DRIVEN_VALUES: Record<string, Value> = {};
type FlushRef = MutableRefObject<(() => void) | null>;
type WireCandidate = { key: string; physicalKey: string; nodeId: string; label: string; reason: string; dot: HTMLButtonElement };

function ComfyValueEditor({ value, choices, integer, multiline, saveInitial = false, flushRef, onSave, onClose }: {
  value: Value; choices?: (string | number)[] | null; integer: boolean; multiline: boolean;
  saveInitial?: boolean;
  flushRef: FlushRef; onSave: (value: Value) => void; onClose: () => void;
}) {
  const [draft, setDraft] = useState(value);
  const current = useRef(value);
  const closed = useRef(false);
  const root = useRef<HTMLDivElement>(null);
  const change = (next: Value) => { current.current = next; setDraft(next); };
  const finish = (save: boolean) => {
    if (closed.current) return;
    closed.current = true;
    flushRef.current = null;
    if (save && (saveInitial || current.current !== value)) onSave(current.current);
    onClose();
  };
  useLayoutEffect(() => {
    const flush = () => finish(true);
    flushRef.current = flush;
    return () => { if (flushRef.current === flush) flushRef.current = null; };
  });
  useLayoutEffect(() => { root.current?.querySelector<HTMLElement>("input, select, textarea")?.focus(); }, []);
  return <div ref={root} className={"comfy-inside-editor" + (multiline ? " multiline" : "")}
    onPointerDown={(event) => event.stopPropagation()}
    onBlur={(event) => { if (!event.currentTarget.contains(event.relatedTarget)) finish(true); }}
    onKeyDown={(event) => {
      if (event.nativeEvent.isComposing || event.keyCode === 229) return;
      if (event.key === "Enter" && event.shiftKey && event.target instanceof HTMLTextAreaElement) return; // 여러 줄 칸의 줄바꿈
      if (event.key === "Escape" || event.key === "Enter") {
        event.preventDefault(); event.stopPropagation(); finish(event.key === "Enter");
      }
    }}>
    {typeof value === "boolean" ? <input aria-label="값 편집" type="checkbox" checked={!!draft} onChange={(event) => change(event.target.checked)} />
      : choices?.length ? <select aria-label="값 편집" value={String(draft)} onChange={(event) => {
        change(choices.find((item) => String(item) === event.target.value) ?? event.target.value);
      }}>{!choices.some(item => String(item) === String(draft)) && <option value={String(draft)}>{String(draft)}</option>}{choices.map((item) => <option key={String(item)} value={String(item)}>{item}</option>)}</select>
      : typeof value === "number" ? <ComfyNumberInput label="값 편집" value={draft as number} onChange={(next) => {
        if (!integer || Number.isInteger(next)) change(next);
      }} onBlur={() => finish(true)} />
      : multiline ? <textarea aria-label="값 편집" value={String(draft)} onChange={(event) => change(event.target.value)} />
      : <input aria-label="값 편집" value={String(draft)} onChange={(event) => change(event.target.value)} />}
  </div>;
}

function ComfyNameEditor({ value, flushRef, onSave, onClose }: {
  value: string; flushRef: FlushRef; onSave: (label: string) => void; onClose: () => void;
}) {
  const t = useT();
  const [draft, setDraft] = useState(value), [error, setError] = useState("");
  const current = useRef(value), closed = useRef(false), composing = useRef(false), input = useRef<HTMLInputElement>(null);
  const finish = (save: boolean) => {
    if (closed.current || (save && composing.current)) return;
    if (save && comfyInputNameHasInvalidChars(current.current)) { setError("이름에 쓸 수 없는 글자가 있습니다"); input.current?.focus(); return; }
    if (save && [...current.current.trim()].length > 20) { setError("이름은 20자까지 쓸 수 있습니다"); input.current?.focus(); return; }
    closed.current = true; flushRef.current = null;
    if (save) onSave(current.current);
    onClose();
  };
  useLayoutEffect(() => {
    const flush = () => finish(true); flushRef.current = flush;
    return () => { if (flushRef.current === flush) flushRef.current = null; };
  });
  useLayoutEffect(() => { input.current?.focus(); input.current?.select(); }, []);
  return <span className="comfy-inside-name-editor" onPointerDown={event => event.stopPropagation()} onDoubleClick={event => event.stopPropagation()}
    onKeyDown={event => {
      event.stopPropagation();
      if (event.nativeEvent.isComposing || event.keyCode === 229) return;
      if (event.key === "Enter" || event.key === "Escape") { event.preventDefault(); finish(event.key === "Enter"); }
    }}>
    <input ref={input} aria-label={t('입력 노드 이름')} value={draft} aria-invalid={!!error || undefined}
      onCompositionStart={() => { composing.current = true; }} onCompositionEnd={() => { composing.current = false; }}
      onChange={event => { current.current = event.target.value; setDraft(event.target.value); setError(""); }} onBlur={() => finish(true)} />
    {error && <small role="alert">{t(error)}</small>}
  </span>;
}

export function ComfyInsideView({ sceneName, workflowName, content, metadata, currentMetadata = metadata, metadataStatus, metadataNotice, nodeMetadataNotice, candidates, params, paramExposed, paramValues, inputRoles, inputNodes, inputNodeOf, inputGroupPlan, inputBindingVersion, cutLinks, onCutLinks, onRestoreCuts, onPlaceInput, onDeleteInputs, onRenameInput,
  drivenValues = EMPTY_DRIVEN_VALUES, assignedMedia, readOnly = false, focusRegion = true, flushRef, insideLayout, layoutNotice, fitEpoch = 0, onMoveNodes, onImportFile, onExport, onResetLayout, onEdit, onRole, onUndo, onRedo, onExit }: {
  cutLinks?: unknown;
  onCutLinks?: (keys: string[], roleKeys: string[]) => void;
  onRestoreCuts?: () => void;
  onPlaceInput?: (kind: "ref" | "text", position?: { x: number; y: number }) => void;
  onDeleteInputs?: (kinds: ("ref" | "text")[], nodeIds?: string[]) => void;
  onRenameInput?: (nodeId: string, label: string) => void;
  fitEpoch?: number;
  insideLayout?: SceneComfyCfg["insideLayout"];
  layoutNotice?: string;
  onMoveNodes?: (positions: Record<string, { x: number; y: number }>, inputs?: NonNullable<SceneComfyCfg['insideLayout']>['inputs'], inputPositions?: Record<string, { x: number; y: number }>) => void;
  onImportFile?: (file: File) => void;
  onExport?: () => void;
  onResetLayout?: () => void;
  sceneName: string;
  workflowName: string;
  content: string;
  metadata: ComfyMetadata;
  currentMetadata?: ComfyMetadata;
  /** null = 이번 들어감의 /parse 대기, undefined = 상태 칸이 없는 옛 허브. */
  metadataStatus?: ComfyMetadataStatus | null;
  metadataNotice?: string;
  nodeMetadataNotice?: (classType: string) => string;
  paramExposed?: string[];
  paramValues?: Record<string, string | number | boolean>;
  params?: SceneComfyCfg["params"];
  inputRoles?: SceneComfyCfg["inputRoles"];
  inputNodes?: SceneComfyCfg["inputNodes"];
  inputNodeOf?: SceneComfyCfg["inputNodeOf"];
  inputGroupPlan?: SceneComfyCfg["inputGroupPlan"];
  inputBindingVersion?: number;
  onRole: (key: string, role: ComfyInputRole | "option" | undefined, param?: NonNullable<SceneComfyCfg["params"]>[number], optionOnly?: true, inputNodeId?: string) => boolean | void;
  /** undefined = /parse 응답 전 — 그동안 점은 잠근다(칸 이름·선택지 없이 노출되지 않게). */
  candidates?: ComfyParamCandidate[];
  drivenValues?: Record<string, Value>;
  /** 밖에서 Multimodal 로 이어 실행 때 묶음에 들어갈 칸("<노드>|<전체 경로>") → 미디어 이름 — 실행 배정(comfyMediaAssignment)과 같은 칸. 보기 전용. */
  assignedMedia?: ReadonlyMap<string, string>;
  readOnly?: boolean;
  /** false = 감싼 창(실행 기록 창)이 초점 영역 — 안쪽이 따로 올리면 Tab 이 안쪽에서만 돌아 창 머리줄 ✕ 에 못 갔다(묶음 리뷰 3 A2). */
  focusRegion?: boolean;
  flushRef: FlushRef;
  onEdit: (key: string, value?: Value) => void;
  onUndo: () => void;
  onRedo: () => void;
  onExit: () => void;
}) {
  const t = useT();
  const needsCurrentInfo = t('현재 노드 정보가 필요합니다 — 연결을 확인하고 ↻로 다시 받으세요');
  const dynamicInputs = useSyncExternalStore(subscribeHubFeatures, () => hubHasFeature(COMFY_DYNAMIC_INPUTS_FEATURE));
  const rootRef = useRef<HTMLDivElement>(null);
  const rawNumberLabels = useMemo(() => {
    const labels = new Map<string, string>();
    if (!readOnly) return labels;
    const pattern = /"(?:\\.|[^"\\])*"|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g;
    const tokens = content.match(pattern) ?? [];
    let prefix = "comfy-raw-number:";
    try {
      while (tokens.some(token => token.startsWith('"') && (JSON.parse(token) as string).includes(prefix))) prefix += ":";
      // Reading must not display a rounded seed as the submitted value.
      const raw = JSON.parse(content.replace(pattern,
        token => token.startsWith('"') ? token : JSON.stringify(prefix + token))) as Record<string, { inputs?: Record<string, unknown> }>;
      for (const [id, node] of Object.entries(raw)) for (const [field, value] of Object.entries(node?.inputs ?? {}))
        if (typeof value === "string" && value.startsWith(prefix)) labels.set(`${id}|${field}`, value.slice(prefix.length));
    } catch { /* 손상된 기록의 그래프 표시는 기존 파서가 처리한다. */ }
    return labels;
  }, [content, readOnly]);
  const viewportRef = useRef<HTMLDivElement>(null);
  useKeyOwner();
  useModalFocus(rootRef, focusRegion);
  const graph = useMemo(() => {
    const active = comfyCutGraph({ content, cutLinks, inputGroupPlan, paramValues: { ...paramValues, ...drivenValues } }, metadata);
    if (!assignedMedia?.size) return active;
    // ComfyUI 처럼 — 묶음 끝 빈 칸에 밖에서 들어갈 미디어가 있으면 그 칸부터 들어갈 만큼 줄을 잇고, 그 아래 빈 칸 하나(보기용 줄, 저장 안 함)
    return { ...active, nodes: active.nodes.map(node => ({ ...node, inputs: node.inputs.flatMap(input => {
      const names = input.definition?.autogrow?.names;
      if (!input.group || !input.missing || !names || !assignedMedia.has(`${node.id}|${input.field}`)) return [input];
      let index = names.indexOf(input.field.slice(input.group.length + 1));
      if (index < 0) return [input];
      const rows = [];
      const existing = new Set(node.inputs.filter(item => item !== input).map(item => item.field));
      for (; index < names.length && assignedMedia.has(`${node.id}|${input.group}.${names[index]}`); index++)
        if (!existing.has(`${input.group}.${names[index]}`)) rows.push({ ...input, field: `${input.group}.${names[index]}` });
      if (index < names.length && !existing.has(`${input.group}.${names[index]}`)) rows.push({ ...input, field: `${input.group}.${names[index]}` });
      return rows;
    }) })) };
  }, [content, cutLinks, inputGroupPlan, metadata, paramValues, drivenValues, assignedMedia]);
  const verified = useCallback((key: string) => {
    const node = graph.nodes.find(node => node.id === key.split('|')[0]);
    const meta = node && ownEntry(currentMetadata, node.classType);
    return !!meta && !meta.incomplete;
  }, [graph, currentMetadata]);
  const { shape, layoutKey } = useMemo(() => {
    const shape = comfyLayoutShape(graph, metadata);
    return { shape, layoutKey: JSON.stringify(shape) };
  }, [graph, metadata]);
  const layoutCache = useRef<{ key: string; nodes: ReturnType<typeof layoutComfyWorkflow> } | null>(null);
  if (layoutCache.current?.key !== layoutKey) layoutCache.current = { key: layoutKey, nodes: layoutComfyWorkflow(shape) };
  const nodeSetKey = JSON.stringify(graph.nodes.map(node => node.id).sort());
  const contentKey = useMemo(() => comfyContentKey(content), [content]);
  const savedLayout = useMemo(() => comfySavedLayout(insideLayout, contentKey), [insideLayout, contentKey]);
  // 끌기 중 매 프레임 다시 그려도 큰 배치를 다시 문자열로 만들지 않게 배치가 바뀔 때만 만든다(1C 독립 리뷰 지적 7)
  const { savedLayoutKey, collapseKey } = useMemo(() => ({ savedLayoutKey: JSON.stringify(savedLayout),
    collapseKey: JSON.stringify(Object.entries(savedLayout?.nodes ?? {}).filter(([, node]) => node.collapsed).map(([id]) => id)) }), [savedLayout]);
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  // 캔버스처럼(Jay 11-27) — 고른 노드(화면 상태, 저장·되돌리기 없음)·끄는 중 미리보기(고른 노드를 함께 옮김)·범위 선택 사각형(뷰 좌표)
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [preview, setPreview] = useState<{ ids: string[]; dx: number; dy: number } | null>(null);
  const [marquee, setMarquee] = useState<{ l: number; t: number; w: number; h: number } | null>(null);
  const positioned = comfyPositionedNodes(layoutCache.current.nodes, savedLayout);
  const nodes = positioned.map((node) => ({ ...node, collapsed: "collapsed" in node && node.collapsed && !expanded.has(node.id),
    ...(preview?.ids.includes(node.id) ? { x: node.x + preview.dx, y: node.y + preview.dy } : {}) }));
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const [camera, setCamera] = useState({ x: 36, y: 36, z: 1 });
  // 한 포인터 동작: nodes = 노드 끌기(고른 노드들) · box = 빈 곳 범위 선택 · 둘 다 없음 = 가운데 단추 화면 이동
  const drag = useRef<{ id: number; x: number; y: number; target: HTMLElement;
    nodes?: { ids: string[]; from: Record<string, { x: number; y: number }>; dx: number; dy: number; moved: boolean };
    box?: { sx: number; sy: number; base: Set<string> } } | null>(null);
  const editorFlushRef = useRef<(() => void) | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const importFile = (file: File) => { flushRef.current?.(); onImportFile?.(file); };
  const finishDrag = (save: boolean) => {
    const active = drag.current;
    if (!active) return;
    drag.current = null; // releasePointerCapture가 lost 이벤트를 보내도 한 번만 끝낸다.
    setPreview(null);
    setMarquee(null);
    const moving = active.nodes;
    if (save && moving?.moved && !readOnly) {
      const positions = Object.fromEntries(positioned.filter(item => !ownEntry(savedLayout?.nodes ?? {}, item.id)).map((item) => [item.id, { x: item.x, y: item.y }]));
      const inputs: NonNullable<SceneComfyCfg['insideLayout']>['inputs'] = {};
      const inputPoints: Record<string, { x: number; y: number }> = {};
      const needsV3 = comfyNodeBindings({ inputBindingVersion }) || moving.ids.some(id => inputPositions.some(node => node.id === id && !['$ref', '$text'].includes(id)));
      for (const id of moving.ids) { // 고른 노드 모두 한 번에 — 저장·되돌리기 한 번
        const input = inputPositions.find(node => node.id === id);
        const point = { x: moving.from[id].x + moving.dx, y: moving.from[id].y + moving.dy };
        if (input) { if (needsV3) inputPoints[input.id] = point; else inputs[input.kind] = point; continue; }
        Object.defineProperty(positions, id, { enumerable: true, configurable: true, writable: true,
          value: point });
      }
      if (Object.keys(inputPoints).length) onMoveNodes?.(positions, undefined, inputPoints);
      else if (Object.keys(inputs).length) onMoveNodes?.(positions, inputs);
      else onMoveNodes?.(positions);
    }
    if (active.target.hasPointerCapture?.(active.id)) active.target.releasePointerCapture(active.id);
  };
  useLayoutEffect(() => {
    const flush = () => { editorFlushRef.current?.(); finishDrag(true); };
    flushRef.current = flush;
    return () => { if (flushRef.current === flush) flushRef.current = null; };
  });
  useLayoutEffect(() => { finishDrag(false); }, [content, readOnly, savedLayoutKey]); // 같은 값의 수신 사본은 끌기를 취소하지 않는다.
  useLayoutEffect(() => { setExpanded(new Set()); }, [content, collapseKey]);
  useLayoutEffect(() => { setSelected(new Set()); }, [content]); // 다른 워크플로면 고르기도 새로
  useEffect(() => () => { drag.current = null; }, []);
  const exposed = new Set(paramExposed);
  const changed = new Set(comfyChangedKeys(graph, paramValues, comfyRoleBindings({ inputBindingVersion }) ? [...(paramExposed || []), ...Object.keys(inputRoles || {})] : paramExposed));
  const [editing, setEditing] = useState<string | null>(null);
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const [notice, setNotice] = useState("");
  const [cutHeld, setCutHeld] = useState(false);
  const cutActive = useRef(false);
  const [cutStroke, setCutStroke] = useState<{ x: number; y: number }[] | null>(null);
  const cut = useRef<{ id: number; x: number; y: number; marked: Set<string>; roles: Set<string> } | null>(null);
  const pointer = useRef({ x: 40, y: 40, cameraTouched: false, fitKey: "", metadata });
  const [wiring, setWiring] = useState<{ id: number; kind: "ref" | "text"; inputNodeId: string; x: number; y: number; candidates: Map<string, WireCandidate>; hit?: WireCandidate } | null>(null);
  const toGraph = (x: number, y: number) => {
    const rect = viewportRef.current!.getBoundingClientRect();
    return { x: (x - rect.left - camera.x) / camera.z, y: (y - rect.top - camera.y) / camera.z };
  };
  const closeMenu = () => { setMenu(null); rootRef.current?.focus(); };
  useLayoutEffect(() => { menuRef.current?.querySelector<HTMLButtonElement>("button")?.focus(); }, [menu]);
  const resetTools = () => {
    const viewport = viewportRef.current;
    for (const id of [cut.current?.id, wiring?.id]) if (id !== undefined && viewport?.hasPointerCapture?.(id)) viewport.releasePointerCapture(id);
    cut.current = null; cutActive.current = false; setCutHeld(false); setCutStroke(null); setWiring(null); };
  useEffect(() => { resetTools(); setMenu(null); }, [content, readOnly]);
  useLayoutEffect(() => { setWiring(null); }, [metadata, currentMetadata, candidates, paramValues, drivenValues, inputRoles, inputNodes, inputNodeOf, inputGroupPlan, inputBindingVersion, paramExposed, cutLinks, readOnly, expanded, savedLayoutKey, dynamicInputs]);
  // 끌기·확대는 매 프레임 다시 그리므로, 그래프에서 나오는 표는 내용이 바뀔 때만 만든다.
  const outputsById = useMemo(() => new Map(graph.nodes.map((node) => [node.id, comfyOutputs(node, graph, metadata)])), [graph, metadata]);
  const shown = useMemo(() => comfyDisplayOrder(graph, metadata), [graph, metadata]); // 그리는 칸 순서만 ComfyUI 처럼
  const nodeById = useMemo(() => new Map(shown.nodes.map((node) => [node.id, node])), [shown]);
  // /parse 는 왔는데 노드 정보가 비었다 = 허브가 ComfyUI 에서 노드 정의를 못 받았다(꺼짐·연결 안 됨) — 종류·목록·선 색이 빠진다
  const noComfyInfo = metadataStatus !== null && !!candidates && graph.drawable && graph.nodes.length > 0 && !Object.keys(metadata).length;
  const { paramByKey, textKeys } = useMemo(() => {
    const candidateByKey = new Map<string, ComfyParamCandidate>();
    for (const item of candidates ?? []) {
      const key = `${item.node_id}|${item.field}`;
      if (!candidateByKey.has(key)) candidateByKey.set(key, item);
    }
    const paramByKey = new Map((params ?? []).map((param) => [param.key, param]));
    for (const node of graph.nodes) for (const input of node.inputs) {
      if ((comfyIsSocket(input) && !(input.missing && input.definition?.type === "STRING")) || (!comfyEditableValue(input.value) && !input.definition?.widget && input.definition?.type !== "STRING") || comfyMediaInput(node, input.field)) continue;
      const key = `${node.id}|${input.field}`;
      const candidate = candidateByKey.get(key) ?? paramByKey.get(key);
      paramByKey.set(key, { key, label: candidate?.label ?? input.field,
        type: candidate?.type ?? (input.definition?.type === "BOOLEAN" || typeof input.value === "boolean" ? "bool"
          : ["INT", "FLOAT"].includes(input.definition?.type ?? "") || typeof input.value === "number" ? "number" : "text"),
        choices: (input.definition?.options?.map(option => option.key) ?? input.definition?.choices ?? candidate?.choices)?.filter(comfyEditableValue), inputType: input.definition?.type ?? ownEntry(metadata, node.classType)?.input_types[input.field] });
    }
    return { paramByKey, textKeys: comfyRoleBindings({ inputBindingVersion }) ? comfyTextKeys({ content, cutLinks, params, inputRoles, inputBindingVersion, paramValues }) : comfyTextDriveKeys(params, content) };
  }, [graph, params, candidates, content, cutLinks, metadata, inputRoles, inputBindingVersion, paramValues]);
  const displayCfg = useMemo(() => comfyLegacyRoleConfig({ content, inputBindingVersion, inputRoles, inputNodes, inputNodeOf, inputGroupPlan, insideLayout,
    params: comfyRoleBindings({ inputBindingVersion }) ? params ?? [...paramByKey.values()].map(param => param.type === "text" && !param.inputType && inputRoles?.[param.key] === "prompt" ? { ...param, inputType: "STRING" } : param) : params,
    paramExposed, paramValues, cutLinks }),
    [content, inputBindingVersion, inputRoles, inputNodes, inputNodeOf, inputGroupPlan, insideLayout, params, paramByKey, paramExposed, paramValues, cutLinks]);
  const roleOf = useCallback((key: string): ComfyInputRole | "option" | undefined => displayCfg.inputRoles?.[key] ?? (paramExposed?.includes(key) ? "option" : undefined),
    [displayCfg, paramExposed]);
  const chooseRole = (key: string, role: ComfyInputRole | "option" | undefined, optionOnly?: true, inputNodeId?: string) => {
    if (role && !verified(key)) { setNotice(needsCurrentInfo); return false; }
    flushRef.current?.();
    if (optionOnly) return onRole(key, role, paramByKey.get(key), true);
    const applied = inputNodeId ? onRole(key, role, paramByKey.get(key), undefined, inputNodeId) : onRole(key, role, paramByKey.get(key));
    if (applied === false) setNotice(verified(key) ? "입력 연결을 적용하지 못했습니다 — 안내를 확인하세요" : needsCurrentInfo);
    return applied;
  };
  const multimodalKeys = useMemo(() => new Set(comfyMultimodalCandidates({ content, cutLinks, inputGroupPlan, paramValues: { ...paramValues, ...drivenValues } }, metadata).map(slot => slot.key)),
    [content, cutLinks, inputGroupPlan, paramValues, drivenValues, metadata]);
  const inactiveDestinationReason = "현재 활성 입력 목적이 아닙니다";
  const displayPromptKeys = useMemo(() => [...comfyPromptKeys(displayCfg, metadata)], [displayCfg, metadata]);
  const inputPositions = comfyDisplayInputNodes(displayCfg, Math.min(0, ...positioned.map(node => node.x)) - COMFY_INPUT_NODE.offsetX, metadata)
    .map(node => ({ ...node, x: node.x + (preview?.ids.includes(node.id) ? preview.dx : 0), y: node.y + (preview?.ids.includes(node.id) ? preview.dy : 0), w: COMFY_INPUT_NODE.width, h: COMFY_INPUT_NODE.height }));
  const [renaming, setRenaming] = useState<{ id: string; content: string } | null>(null);
  // pointer capture가 click·dblclick을 viewport로 보내므로 원래 누른 이름 두 개를 기억한다.
  const namePress = useRef<{ id: string; x: number; y: number; pointerId: number; moved: boolean; blocked: boolean;
    previous?: { id: string; moved: boolean; blocked: boolean } } | null>(null);
  const renameLive = useRef({ content, readOnly, inputPositions, onRenameInput });
  renameLive.current = { content, readOnly, inputPositions, onRenameInput };
  const beginRename = (id: string) => {
    if (readOnly || !onRenameInput) return;
    namePress.current = null;
    flushRef.current?.(); resetTools(); finishDrag(false); setEditing(null);
    setSelected(new Set([id])); setRenaming({ id, content });
  };
  useLayoutEffect(() => {
    if (renaming && (readOnly || content !== renaming.content || !inputPositions.some(node => node.id === renaming.id))) setRenaming(null);
  }, [readOnly, content, inputNodes, renaming]);
  useLayoutEffect(() => { namePress.current = null; }, [content, readOnly]);
  function preferredInput(kind: "ref" | "text") {
    const chosen = inputPositions.filter(node => node.kind === kind && selected.has(node.id));
    return chosen.length === 1 ? chosen[0] : inputPositions.find(node => node.kind === kind);
  }
  const preferredRefId = preferredInput("ref")?.id, preferredTextId = preferredInput("text")?.id;
  const derivedOwner = useCallback((key: string) => {
    const index = displayPromptKeys.indexOf(key); return index > 0 ? `$text${index + 1}` : "$text";
  }, [displayPromptKeys]);
  const inputConnection = useCallback((kind: "ref" | "text", key: string, physicalKey = key, toggle = true, inputNodeId?: string) => {
    const [id, field] = physicalKey.split("|"), node = graph.nodes.find(node => node.id === id);
    const input = node?.inputs.find(input => input.field === field);
    const role: ComfyInputRole = kind === "ref" ? "multimodal" : "prompt";
    let reason = readOnly ? "보기 모드" : "";
    const owner = inputNodeId ?? (kind === "ref" ? preferredRefId : preferredTextId);
    // 옛 자동 파생 역할의 R/T는 기존 노출 상태를 기준으로 명시 전환·해제한다.
    const current = roleOf(key) === role
      && (comfyRoleBindings({ inputBindingVersion }) || !!paramExposed?.includes(key))
      && (comfyNodeBindings({ inputBindingVersion }) ? inputNodeOf?.[key] === owner : kind === "ref" ? owner === "$ref" : derivedOwner(key) === owner);
    if (!reason && comfyInputNodesError({ inputBindingVersion, inputNodes, inputNodeOf, inputRoles, inputGroupPlan })) reason = "입력 노드 정보가 손상되었습니다";
    if (!reason && !verified(key) && (!current || !toggle || !comfyRoleBindings({ inputBindingVersion }))) reason = needsCurrentInfo;
    if (!reason && input?.link && (!current || !toggle)) reason = "먼저 Y 로 선을 끊으세요";
    if (!reason && !current) {
      if (input?.link) reason = "먼저 Y 로 선을 끊으세요";
      else if (id.includes(":")) reason = "서브그래프 입력은 지원하지 않습니다";
      else if (kind === "ref") {
        if (!multimodalKeys.has(key)) reason = "빈 미디어 칸·허용 묶음·기존 로더 파일 칸만 지원";
        // 기능 변경 직후 React가 다시 그리기 전인 이벤트도 최신 지원 여부로 검사한다.
        else if (!comfyMediaInput(node!, field) && !hubHasFeature(COMFY_DYNAMIC_INPUTS_FEATURE)) reason = "허브의 동적 입력 지원이 필요합니다";
      } else {
        const param = paramByKey.get(key);
        if (param?.inputType !== "STRING" || param.type !== "text" || param.choices?.length || input?.definition?.upload || input?.definition?.autogrow)
          reason = "STRING 글 칸 정의 필요";
      }
    }
    return { reason, current, role };
  }, [graph, readOnly, roleOf, verified, needsCurrentInfo, multimodalKeys, paramByKey, preferredRefId, preferredTextId, inputBindingVersion, inputNodes, inputNodeOf, inputRoles, derivedOwner, paramExposed]);
  const connectInput = (kind: "ref" | "text", key: string, physicalKey = key, toggle = true, inputNodeId?: string) => {
    const { reason, current, role } = inputConnection(kind, key, physicalKey, toggle, inputNodeId);
    if (reason) { setNotice(reason); return; }
    if (!current || toggle) {
      if (chooseRole(key, current && toggle ? undefined : role, undefined, current && toggle ? undefined : inputNodeId ?? preferredInput(kind)?.id) === false) {
        setNotice("입력 연결을 적용하지 못했습니다 — 안내를 확인하세요"); return;
      }
    }
    setNotice(`${kind === "ref" ? "Ref · Multimodal" : "Text · Prompt"} ${current && toggle ? "해제" : "연결"}`);
  };
  const startWiring = (id: number, kind: "ref" | "text", x: number, y: number, inputNodeId: string) => {
    const candidates = new Map<string, WireCandidate>();
    for (const dot of viewportRef.current!.querySelectorAll<HTMLButtonElement>('[data-input-key]')) {
      const node = dot.closest<HTMLElement>('[data-node-id]');
      if (!node || node.classList.contains('collapsed')) continue;
      const key = dot.dataset.inputKey!, physicalKey = dot.dataset.physicalKey ?? key;
      candidates.set(physicalKey, { key, physicalKey, nodeId: node.dataset.nodeId!, label: physicalKey.split('|')[1], dot,
        reason: inputConnection(kind, key, physicalKey, false, inputNodeId).reason });
    }
    setWiring({ id, kind, inputNodeId, ...toGraph(x, y), candidates });
  };
  const wireHit = (active: NonNullable<typeof wiring>, x: number, y: number, target: EventTarget | null): WireCandidate | undefined => {
    const viewport = viewportRef.current!;
    const elements = document.elementsFromPoint?.(x, y) ?? [];
    const rect = viewport.getBoundingClientRect();
    if ((rect.width || rect.height) && (x < rect.left || x > rect.right || y < rect.top || y > rect.bottom)) return;
    if (!elements.length) {
      const dot = target instanceof Element ? target.closest<HTMLElement>('[data-input-key]') : null;
      if (!dot || !viewport.contains(dot) || dot.closest('.collapsed, .comfy-inside-editor, .comfy-inside-output')) return;
      return active.candidates.get(dot.dataset.physicalKey ?? dot.dataset.inputKey!);
    }
    const top = elements.find(element => !element.closest('.comfy-inside-wires'));
    if (!top || !viewport.contains(top) || top.closest('.scene-nodepick, .scene-nodepick-backdrop, .comfy-inside-editor, .comfy-inside-output, [data-input-node]')) return;
    const node = top.closest<HTMLElement>('[data-node-id]');
    if (!node || node.classList.contains('collapsed')) return;
    const direct = top.closest('.comfy-inside-input')?.querySelector<HTMLButtonElement>('[data-input-key]')
      ?? top.closest('.comfy-inside-row, .comfy-inside-widget')?.querySelector<HTMLButtonElement>('[data-input-key]');
    if (direct) return active.candidates.get(direct.dataset.physicalKey ?? direct.dataset.inputKey!);
    return [...active.candidates.values()].filter(item => item.nodeId === node.dataset.nodeId && !item.reason)
      .sort((a, b) => Math.abs(a.dot.getBoundingClientRect().top + a.dot.getBoundingClientRect().height / 2 - y)
        - Math.abs(b.dot.getBoundingClientRect().top + b.dot.getBoundingClientRect().height / 2 - y))[0];
  };
  const wirePoint = (active: NonNullable<typeof wiring>, x: number, y: number, target: EventTarget | null) => {
    const hit = wireHit(active, x, y, target), rect = hit?.dot.getBoundingClientRect();
    return { ...active, ...toGraph(rect && !hit!.reason ? rect.left + rect.width / 2 : x, rect && !hit!.reason ? rect.top + rect.height / 2 : y), hit };
  };
  const wireClass = (physicalKey: string) => {
    if (!wiring) return '';
    const candidate = wiring.candidates.get(physicalKey);
    return candidate ? wiring.hit === candidate ? candidate.reason ? ' wire-rejected' : ' wire-attached'
      : candidate.reason ? ' wire-dimmed' : ' wire-compatible' : '';
  };
  const socketKeys = (event: React.KeyboardEvent<HTMLButtonElement>, key: string, physicalKey = key) => {
    if (event.ctrlKey || event.metaKey || event.altKey || event.nativeEvent.isComposing) return;
    const kind = event.key.toLowerCase() === "r" ? "ref" : event.key.toLowerCase() === "t" ? "text" : undefined;
    if (kind) { event.preventDefault(); event.stopPropagation(); if (!event.repeat) connectInput(kind, key, physicalKey); }
  };
  const inactive = useMemo(() => comfyInactiveSources(parseComfyWorkflow(content), graph), [content, graph]);
  const socketDescriptions = useMemo(() => new Map(graph.nodes.flatMap(node => node.inputs.map(input => {
    const physicalKey = `${node.id}|${input.field}`, key = `${node.id}|${input.group ?? input.field}`;
    return [physicalKey, `R: Ref · ${inputConnection("ref", key, physicalKey).reason || "잇기/떼기 가능"} · T: Text · ${inputConnection("text", key, physicalKey).reason || "잇기/떼기 가능"}`];
  }))), [graph, inputConnection, dynamicInputs]);
  const socketDescription = (_key: string, physicalKey = _key) => socketDescriptions.get(physicalKey);
  const createInput = (kind: "ref" | "text") => {
    if (!readOnly) { flushRef.current?.(); onPlaceInput?.(kind, toGraph(pointer.current.x, pointer.current.y)); }
    closeMenu();
  };
  const inputNodeSetKey = inputPositions.map(node => node.id).join(",");
  const selectableNodes = [...nodes, ...inputPositions];
  const unappliedValues = useMemo(() => comfyUnappliedValueKeys(content, paramValues ?? {}, currentMetadata, cutLinks), [content, paramValues, currentMetadata, cutLinks]);
  const unavailableRoles = Object.entries(inputRoles ?? {}).filter(([key, role]) => !(role === "prompt" ? textKeys : multimodalKeys).has(key)).map(([key]) => key);
  const cutStatus = useMemo(() => comfyCutStatus({ content, cutLinks, paramValues: { ...paramValues, ...drivenValues } }, metadata),
    [content, cutLinks, inputGroupPlan, paramValues, drivenValues, metadata]);
  const sampleCut = (x: number, y: number) => {
    const active = cut.current;
    if (!active) return;
    const steps = Math.max(1, Math.ceil(Math.hypot(x - active.x, y - active.y) / 8));
    for (let index = 1; index <= steps; index++) {
      const cx = active.x + (x - active.x) * index / steps, cy = active.y + (y - active.y) * index / steps;
      for (const element of document.elementsFromPoint(cx, cy)) {
        const key = element.getAttribute("data-cut-key"), role = element.getAttribute("data-cut-role");
        if (key) active.marked.add(key);
        if (role) active.roles.add(role);
      }
    }
    active.x = x; active.y = y;
    setCutStroke(points => [...(points ?? []), toGraph(x, y)]);
  };
  const roleLinks = Object.entries(displayCfg.inputRoles ?? {}).flatMap(([key, role]) => {
    if (!comfyNodeBindings({ inputBindingVersion }) && role === "prompt" && !displayPromptKeys.includes(key)) return [];
    const [id, field] = key.split("|"), node = nodeById.get(id), rect = byId.get(id);
    const from = inputPositions.find(input => input.id === (comfyNodeBindings({ inputBindingVersion }) ? inputNodeOf?.[key] : role === "multimodal" ? "$ref" : derivedOwner(key)));
    if (!node || !rect || !from) return [];
    const input = node.inputs.find(input => input.field === field) ?? node.inputs.find(input => input.group === field && input.missing) ?? node.inputs.find(input => input.group === field);
    if (!input) return [];
    const sockets = node.inputs.filter(comfyIsSocket), widgets = node.inputs.filter(input => !comfyIsSocket(input));
    const widgetIndex = widgets.indexOf(input);
    const before = widgets.slice(0, widgetIndex).reduce((height, item) => height + (comfyMultiline(item.field, item.value, item.definition?.type) ? 106 : 28), 0);
    const y2 = rect.y + (rect.collapsed ? COMFY_HEADER_HEIGHT / 2 : COMFY_HEADER_HEIGHT + (widgetIndex < 0 ? (sockets.indexOf(input) + .5) * COMFY_ROW_HEIGHT
      : Math.max(sockets.length, outputsById.get(id)?.length ?? 0) * COMFY_ROW_HEIGHT + before + 14));
    const x1 = from.x + from.w, y1 = from.y + COMFY_INPUT_NODE.socketY, x2 = rect.x + 14;
    return [{ key, role, inputNodeId: from.id, field: input.field, d: `M${x1},${y1} C${x1 + 60},${y1} ${x2 - 60},${y2} ${x2},${y2}` }];
  });
  const exit = () => { flushRef.current?.(); onExit(); };

  useLayoutEffect(() => {
    const fitKey = JSON.stringify([fitEpoch, contentKey]);
    // 메타 때문에 Ref/Text가 새로 보여도 사용자가 옮긴 보기는 보존한다.
    if (pointer.current.fitKey !== fitKey || pointer.current.metadata === metadata) pointer.current.cameraTouched = false;
    pointer.current.fitKey = fitKey;
    pointer.current.metadata = metadata;
    const viewport = viewportRef.current;
    if (!viewport || !nodes.length || drag.current?.nodes || pointer.current.cameraTouched) return;
    const fitNodes = [...nodes, ...inputPositions];
    const minX = Math.min(...fitNodes.map((node) => node.x)), minY = Math.min(...fitNodes.map((node) => node.y));
    const width = Math.max(...fitNodes.map((node) => node.x + node.w)) - minX;
    const height = Math.max(...fitNodes.map((node) => node.y + ("collapsed" in node && node.collapsed ? COMFY_HEADER_HEIGHT : node.h))) - minY;
    const fit = () => {
      if (drag.current?.nodes || pointer.current.cameraTouched) return false;
      const rect = viewport.getBoundingClientRect();
      if (!rect.width || !rect.height) return false;
      const z = Math.min(1, Math.max(1, rect.width - 72) / width, Math.max(1, rect.height - 72) / height);
      setCamera({ x: (rect.width - width * z) / 2 - minX * z, y: (rect.height - height * z) / 2 - minY * z, z });
      return true;
    };
    if (fit()) return;
    const observer = new ResizeObserver(() => { if (fit()) observer.disconnect(); });
    observer.observe(viewport);
    return () => observer.disconnect();
    // 같은 구조에서 값·선택·카메라만 바뀌면 사용자가 옮긴 위치를 보존한다.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [nodeSetKey, inputNodeSetKey, fitEpoch, metadata, content]); // 입력 노드 생성/삭제·새 API·명시적 맞춤만 사용자 카메라를 초기화한다.

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229 || isTypingTarget(event.target) || isTypingTarget(document.activeElement)) return;
      const key = event.key.toLowerCase();
      if (event.key === "Escape" && (cutActive.current || cut.current || wiring)) {
        event.preventDefault(); event.stopPropagation(); resetTools(); return;
      }
      if (menu) {
        if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); closeMenu(); }
        else if (!event.ctrlKey && !event.altKey && !event.metaKey && (key === "r" || key === "t")) { event.preventDefault(); event.stopPropagation(); if (!event.repeat) createInput(key === "r" ? "ref" : "text"); }
        return;
      }
      if (!event.ctrlKey && !event.metaKey && !event.altKey && backgroundBlockCount() <= 1) {
        if (event.key === "F2" && !event.shiftKey && !event.repeat && selected.size === 1 && !readOnly) {
          const node = inputPositions.find(node => selected.has(node.id));
          if (node) { event.preventDefault(); event.stopPropagation(); beginRename(node.id); return; }
        }
        if (key === "y" && !readOnly) {
          event.preventDefault(); event.stopPropagation();
          if (!graph.nodes.some(node => verified(`${node.id}|`))) { setNotice(needsCurrentInfo); return; }
          if (cutStatus.error) { setNotice(cutStatus.error); return; }
          cutActive.current = true; setCutHeld(true); return;
        }
        if (event.key === "Delete" && inputPositions.some(node => selected.has(node.id)) && !readOnly) {
          event.preventDefault(); event.stopPropagation();
          resetTools(); finishDrag(false);
          onDeleteInputs?.(inputPositions.filter(node => selected.has(node.id)).map(node => node.kind), inputPositions.filter(node => selected.has(node.id)).map(node => node.id));
          setSelected(new Set()); return;
        }
        const focus = document.activeElement;
        const background = focus === rootRef.current || focus === viewportRef.current;
        if (background && !event.repeat && (key === "r" || key === "t" || event.key === "Tab")) {
          event.preventDefault(); event.stopPropagation();
          if (event.key === "Tab") {
            const rect = viewportRef.current!.getBoundingClientRect();
            setMenu({ x: Math.max(0, Math.min(pointer.current.x - rect.left, rect.width - 150)), y: Math.max(0, Math.min(pointer.current.y - rect.top, rect.height - 90)) });
          } else createInput(key === "r" ? "ref" : "text");
          return;
        }
      }
      if (event.key === "Escape" && (drag.current?.nodes || drag.current?.box)) {
        event.preventDefault(); event.stopPropagation(); finishDrag(false); return;
      }
      // Esc = 고르기 풀기(끄는 중이 아닐 때 — 글 칸의 Esc 는 그 칸 몫)
      if (event.key === "Escape" && selected.size && !isTypingTarget(event.target) && !isTypingTarget(document.activeElement)) {
        event.preventDefault(); event.stopPropagation(); setSelected(new Set()); return;
      }
      if ((event.ctrlKey || event.metaKey) && !event.altKey && !event.repeat && !event.isComposing
        && !isTypingTarget(event.target) && !isTypingTarget(document.activeElement) && backgroundBlockCount() <= 1) {
        const key = event.key.toLowerCase();
        if (key === "a") { // 모두 고르기(캔버스와 같음)
          event.preventDefault(); event.stopPropagation(); setSelected(new Set(selectableNodes.map((node) => node.id))); return;
        }
        if (key === "z" || key === "y") {
          event.preventDefault(); event.stopPropagation();
          if (!readOnly) { resetTools(); finishDrag(false); if (key === "y" || event.shiftKey) onRedo(); else onUndo(); }
          return;
        }
      }
      if (event.key.toLowerCase() !== "u" || event.ctrlKey || event.metaKey || event.altKey || event.repeat
        || event.isComposing || event.keyCode === 229 || isTypingTarget(event.target)
        || isTypingTarget(document.activeElement) || backgroundBlockCount() > 1) return;
      event.preventDefault();
      event.stopPropagation();
      exit();
    };
    const release = (event: KeyboardEvent) => {
      if (event.key.toLowerCase() === "y" || event.code === "KeyY") { cutActive.current = false; setCutHeld(false); }
    };
    const blur = () => { resetTools(); finishDrag(false); };
    window.addEventListener("keydown", onKey);
    window.addEventListener("keyup", release);
    window.addEventListener("blur", blur);
    return () => { window.removeEventListener("keydown", onKey); window.removeEventListener("keyup", release); window.removeEventListener("blur", blur); };
  });

  useEffect(() => {
    const viewport = viewportRef.current;
    if (!viewport) return;
    const onWheel = (event: WheelEvent) => {
      event.stopPropagation();
      // 긴 글 칸만 제 스크롤 — 초점 받은 숫자 칸은 기본 동작에 맡기면 휠로 값이 바뀐다(바깥 보드와 같게 막는다)
      if (event.target instanceof Element && event.target.closest(".comfy-inside-editor textarea, .comfy-inside-multiline")) return;
      event.preventDefault();
      pointer.current.cameraTouched = true;
      const rect = viewport.getBoundingClientRect();
      const x = event.clientX - rect.left, y = event.clientY - rect.top;
      setCamera((prev) => {
        const z = Math.max(0.15, Math.min(2.5, prev.z * Math.exp(-event.deltaY * 0.001)));
        return { x: x - (x - prev.x) * z / prev.z, y: y - (y - prev.y) * z / prev.z, z };
      });
    };
    const root = rootRef.current!;
    root.addEventListener("wheel", onWheel, { passive: false });
    return () => root.removeEventListener("wheel", onWheel);
  }, []);

  return (
    <div className="comfy-inside" ref={rootRef} tabIndex={-1} role="region" aria-label="Comfy 워크플로 안쪽"
      style={{ '--comfy-input-header': `${COMFY_INPUT_NODE.header}px`, '--comfy-input-socket-y': `${COMFY_INPUT_NODE.socketY}px` } as CSSProperties}
      onMouseDown={(event) => event.stopPropagation()} onClick={(event) => event.stopPropagation()}
      onDoubleClick={(event) => event.stopPropagation()} onContextMenu={(event) => { event.preventDefault(); event.stopPropagation(); }}
      onDragOver={(event) => { event.preventDefault(); event.stopPropagation(); }} onDrop={(event) => {
        event.preventDefault(); event.stopPropagation();
        const file = event.dataTransfer.files?.[0];
        if (file && !readOnly) importFile(file);
      }}>
      <nav className="comfy-inside-path" aria-label="워크플로 경로">
        <button onClick={exit}>캔버스 · {sceneName}</button>
        <span>› Comfy · {workflowName || "workflow"}</span>
        <input ref={fileRef} type="file" accept=".json,application/json" hidden aria-label="ComfyUI 배치 파일"
          onChange={(event) => { const file = event.currentTarget.files?.[0]; event.currentTarget.value = "";
            if (file && !readOnly) importFile(file); }} />
        <div className="comfy-inside-actions">
          <button disabled={readOnly} onClick={() => fileRef.current?.click()}>ComfyUI Import</button>
          {onExport && <button onClick={onExport}>ComfyUI Export</button>}
          <button className="comfy-inside-auto" disabled={readOnly || !insideLayout}
            title={t("자동 배치 — 옮긴 자리·가져온 배치를 지우고 처음처럼")}
            aria-label={t("자동 배치 — 옮긴 자리·가져온 배치를 지우고 처음처럼")}
            onClick={() => { flushRef.current?.(); onResetLayout?.(); }}>
            <svg aria-hidden="true" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
              <rect x="1.5" y="2" width="4.5" height="3.5" rx="1" /><rect x="10" y="2" width="4.5" height="3.5" rx="1" />
              <rect x="5.75" y="10.5" width="4.5" height="3.5" rx="1" />
              <polyline points="3.75,5.5 3.75,8 12.25,8 12.25,5.5" /><line x1="8" y1="8" x2="8" y2="10.5" />
            </svg>
          </button>
        </div>
      </nav>
      {layoutNotice && <p className="comfy-inside-notice comfy-inside-layout-notice" role="status">{layoutNotice}</p>}
      {metadataNotice && <p className="comfy-inside-notice" role="status">{metadataNotice}</p>}
      {noComfyInfo && <p className="comfy-inside-notice" role="status">{comfyMetadataMessage(metadataStatus ?? undefined).long}</p>}
      {Object.values(metadata).some(meta => meta.incomplete) && <p className="comfy-inside-notice" role="status">
        노드 정보 불완전 — API에 있는 칸만 표시합니다. 새 빈 칸과 묶음은 지원 확인이 필요합니다
      </p>}
      {unappliedValues.length > 0 && <div className="comfy-inside-notice" role="status">
        현재 API에 적용되지 않는 저장값이 있습니다 · 삭제한 뒤 다시 실행하세요
        {unappliedValues.map(key => <button key={key} className="comfy-inside-invalid-role" data-unapplied-key={key}
          aria-label={`${key} 저장값 삭제`} disabled={readOnly} onClick={() => { flushRef.current?.(); onEdit(key); }}>
          {key} · 저장값 삭제
        </button>)}
      </div>}
      {unavailableRoles.length > 0 && <div className="comfy-inside-notice" role="status">
        저장된 역할의 목적이 비활성이거나 지원 확인이 필요합니다 · 역할을 보존하며 실행을 막습니다
        {unavailableRoles.map(key => <button key={key} className="comfy-inside-invalid-role" title={inactiveDestinationReason}
          disabled={readOnly} onClick={() => chooseRole(key, undefined)}>{key} · {inputRoles?.[key] === "prompt" ? "Prompt" : "Multimodal"} 해제</button>)}
      </div>}
      {cutStatus.error && <div className="comfy-inside-notice" role="status">
        {cutStatus.error} · 실행과 끊기 편집을 막습니다
        {cutStatus.damaged && <button disabled={readOnly} title="저장된 끊김을 모두 풀면 원래 선이 돌아옵니다. Ctrl+Z 한 번으로 되돌릴 수 있습니다"
          onClick={() => { flushRef.current?.(); onRestoreCuts?.(); }}>이 끊김 풀기 · 원래 선 복원</button>}
      </div>}
      {cutStatus.inactive.length > 0 && <div className="comfy-inside-notice" role="status">
        비활성 끊김: {cutStatus.inactive.join(", ")} · 실행을 막지 않습니다 · 원래 옵션이면 다시 적용됩니다
      </div>}
      {notice && <p className="comfy-inside-notice" role="status">{notice}</p>}
      <div className={"comfy-inside-viewport" + (cutHeld ? " cutting" : "")} ref={viewportRef} tabIndex={-1}
        onDoubleClick={event => {
          event.stopPropagation();
          const direct = (event.target as Element).closest(".comfy-inside-input-name")?.closest<HTMLElement>("[data-input-node-id]")?.dataset.inputNodeId;
          const press = namePress.current, id = direct ?? press?.id;
          if (!id || renaming || readOnly || event.button !== 0 || event.shiftKey || event.ctrlKey || event.metaKey || event.altKey || selected.size > 1) return;
          if (press && (press.id !== id || press.blocked || press.moved || (press.previous && (press.previous.id !== id || press.previous.blocked || press.previous.moved)))) return;
          if (!direct && !press?.previous) return;
          beginRename(id);
        }}
        onPointerDownCapture={event => {
          const nameId = (event.target as Element).closest(".comfy-inside-input-name")?.closest<HTMLElement>("[data-input-node-id]")?.dataset.inputNodeId;
          const previous = namePress.current;
          namePress.current = nameId ? { id: nameId, x: event.clientX, y: event.clientY, pointerId: event.pointerId, moved: false,
            blocked: event.button !== 0 || readOnly || event.shiftKey || event.ctrlKey || event.metaKey || event.altKey || (selected.size > 1 && selected.has(nameId)),
            previous: previous ? { id: previous.id, moved: previous.moved || Math.hypot(event.clientX - previous.x, event.clientY - previous.y) >= 4, blocked: previous.blocked } : undefined } : null;
        }}
        onPointerDown={(event) => {
          if (event.button !== 0 && event.button !== 1) return;
          // 캔버스처럼(Jay 11-27): 가운데 = 화면 이동(노드 위에서도 — 1C 독립 리뷰 지적 6) · 왼쪽 + 노드 몸통 = 고르기·끌기 ·
          //  왼쪽 + 빈 곳 = 범위 선택. 단추·값 칸·글 칸 위의 왼쪽 누름은 그것의 동작.
          const el = event.target as Element;
          pointer.current.x = event.clientX; pointer.current.y = event.clientY;
          if (cutActive.current && event.button === 0 && !readOnly && !el.closest("input, select, textarea")) {
            event.preventDefault(); event.stopPropagation(); finishDrag(false);
            cut.current = { id: event.pointerId, x: event.clientX, y: event.clientY, marked: new Set(), roles: new Set() };
            setCutStroke([toGraph(event.clientX, event.clientY)]);
            event.currentTarget.setPointerCapture(event.pointerId); sampleCut(event.clientX, event.clientY); return;
          }
          const inputKind = el.closest<HTMLElement>("[data-input-node]")?.dataset.inputNode as "ref" | "text" | undefined;
          if (inputKind && event.button === 0 && el.closest('[data-input-output]') && !event.shiftKey && !event.ctrlKey && !event.metaKey) {
            event.preventDefault(); event.stopPropagation();
            rootRef.current?.focus();
            if (readOnly) return;
            flushRef.current?.();
            startWiring(event.pointerId, inputKind, event.clientX, event.clientY, el.closest<HTMLElement>("[data-input-node-id]")!.dataset.inputNodeId!);
            event.currentTarget.setPointerCapture(event.pointerId); return;
          }
          if (!inputKind && el.closest(event.button === 0 ? "button, input, select, textarea" : "input, select, textarea")) return;
          flushRef.current?.();
          event.preventDefault();
          event.stopPropagation();
          rootRef.current?.focus();
          const start = { id: event.pointerId, x: event.clientX, y: event.clientY, target: event.currentTarget };
          const add = event.shiftKey || event.ctrlKey || event.metaKey;
          const nodeId = event.button === 0 ? inputKind ? el.closest<HTMLElement>("[data-input-node-id]")?.dataset.inputNodeId : (el.closest(".comfy-inside-node") as HTMLElement | null)?.dataset.nodeId : undefined;
          if (nodeId !== undefined) {
            if (add) { // Shift/Ctrl+클릭 = 고르기 더하기·빼기(끌지 않음)
              setSelected((prev) => { const next = new Set(prev); if (next.has(nodeId)) next.delete(nodeId); else next.add(nodeId); return next; });
              return;
            }
            const allById = new Map(selectableNodes.map(node => [node.id, node]));
            const ids = selected.has(nodeId) ? [...selected].filter((id) => allById.has(id)) : [nodeId];
            if (!selected.has(nodeId)) setSelected(new Set([nodeId]));
            if (readOnly) return; // 보기 모드는 고르기만
            event.currentTarget.setPointerCapture(event.pointerId);
            drag.current = { ...start, nodes: { ids, from: Object.fromEntries(ids.map((id) => [id, { x: allById.get(id)!.x, y: allById.get(id)!.y }])),
              dx: 0, dy: 0, moved: false } };
            return;
          }
          event.currentTarget.setPointerCapture(event.pointerId);
          if (event.button === 1) { drag.current = start; return; }
          const rect = event.currentTarget.getBoundingClientRect();
          drag.current = { ...start, box: { sx: event.clientX - rect.left, sy: event.clientY - rect.top, base: add ? new Set(selected) : new Set() } };
        }}
        onPointerMove={(event) => {
          if (namePress.current?.pointerId === event.pointerId && Math.hypot(event.clientX - namePress.current.x, event.clientY - namePress.current.y) >= 4) namePress.current.moved = true;
          pointer.current.x = event.clientX; pointer.current.y = event.clientY;
          if (cut.current?.id === event.pointerId) { sampleCut(event.clientX, event.clientY); return; }
          if (wiring?.id === event.pointerId) { setWiring(wirePoint(wiring, event.clientX, event.clientY, event.target)); return; }
          const prev = drag.current;
          if (!prev || prev.id !== event.pointerId) return;
          const dx = event.clientX - prev.x, dy = event.clientY - prev.y;
          if (prev.nodes) {
            prev.nodes.dx = dx / camera.z; prev.nodes.dy = dy / camera.z;
            prev.nodes.moved = Math.hypot(dx, dy) > 2;
            setPreview({ ids: prev.nodes.ids, dx: prev.nodes.dx, dy: prev.nodes.dy });
          } else if (prev.box) {
            const rect = event.currentTarget.getBoundingClientRect();
            const cx = event.clientX - rect.left, cy = event.clientY - rect.top;
            setMarquee({ l: Math.min(prev.box.sx, cx), t: Math.min(prev.box.sy, cy), w: Math.abs(cx - prev.box.sx), h: Math.abs(cy - prev.box.sy) });
          } else {
            if (dx || dy) pointer.current.cameraTouched = true;
            prev.x = event.clientX; prev.y = event.clientY;
            setCamera((camera) => ({ ...camera, x: camera.x + dx, y: camera.y + dy }));
          }
        }}
        onPointerUp={(event) => {
          if (namePress.current?.pointerId === event.pointerId && Math.hypot(event.clientX - namePress.current.x, event.clientY - namePress.current.y) >= 4) namePress.current.moved = true;
          if (cut.current?.id === event.pointerId) {
            sampleCut(event.clientX, event.clientY);
            const active = cut.current, allowed = comfyCuttableKeys({ content, cutLinks, paramValues }, currentMetadata);
            const keys = [...active.marked].filter(key => verified(key) && allowed.has(key)), refused = active.marked.size - keys.length;
            const roles = [...active.roles].filter(verified);
            if (keys.length || roles.length) onCutLinks?.(keys, roles);
            if ([...active.marked, ...active.roles].some(key => !verified(key))) setNotice(needsCurrentInfo);
            else if (refused) setNotice(`Ref·Text 로 바꿀 수 없는 선 ${refused}개는 그대로 두었습니다`);
            cut.current = null; setCutStroke(null);
            if (event.currentTarget.hasPointerCapture?.(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
            return;
          }
          if (wiring?.id === event.pointerId) {
            const hit = wireHit(wiring, event.clientX, event.clientY, event.target);
            if (hit && !hit.reason) connectInput(wiring.kind, hit.key, hit.physicalKey, false, wiring.inputNodeId);
            else if (hit?.reason) setNotice(hit.reason);
            else setNotice("받는 칸의 점에 놓으세요");
            setWiring(null);
            if (event.currentTarget.hasPointerCapture?.(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
            return;
          }
          const prev = drag.current;
          if (prev?.id !== event.pointerId) return;
          if (prev.box) {
            // 범위 선택 — 사각형(뷰 좌표)을 그래프 좌표로 바꿔 걸친 노드를 고른다. 거의 안 움직였으면 빈 곳 클릭 = 풀기(Shift 면 그대로)
            const rect = event.currentTarget.getBoundingClientRect();
            const cx = event.clientX - rect.left, cy = event.clientY - rect.top;
            const l = Math.min(prev.box.sx, cx), t = Math.min(prev.box.sy, cy), r = Math.max(prev.box.sx, cx), b = Math.max(prev.box.sy, cy);
            if (r - l < 3 && b - t < 3) setSelected(prev.box.base);
            else {
              const gl = (l - camera.x) / camera.z, gt = (t - camera.y) / camera.z, gr = (r - camera.x) / camera.z, gb = (b - camera.y) / camera.z;
              const hit = selectableNodes.filter((node) => node.x < gr && node.x + node.w > gl && node.y < gb
                && node.y + ('collapsed' in node && node.collapsed ? COMFY_HEADER_HEIGHT : node.h) > gt).map((node) => node.id);
              setSelected(new Set([...prev.box.base, ...hit]));
            }
          }
          finishDrag(true);
        }}
        onPointerCancel={(event) => { namePress.current = null; resetTools(); if (drag.current?.id === event.pointerId) finishDrag(false); }}
        onLostPointerCapture={(event) => { if (cut.current?.id === event.pointerId || wiring?.id === event.pointerId) resetTools(); if (drag.current?.id === event.pointerId) finishDrag(false); }}>
        {cutHeld && <div className="scene-cut-hint">✂ 연결 자르기 — 드래그로 선을 지나가고 손을 떼면 끊깁니다</div>}
        {menu && <><div className="scene-nodepick-backdrop" onPointerDown={event => { event.stopPropagation(); closeMenu(); }} />
          <div ref={menuRef} className="scene-nodepick" role="menu" aria-label="입력 노드" style={{ left: menu.x, top: menu.y }}
            onPointerDown={event => event.stopPropagation()} onKeyDown={event => {
              if (event.key === "ArrowDown" || event.key === "ArrowUp" || event.key === "Tab") {
                event.preventDefault(); event.stopPropagation();
                const buttons = [...event.currentTarget.querySelectorAll<HTMLButtonElement>("button:not(:disabled)")];
                const step = event.key === "ArrowUp" || (event.key === "Tab" && event.shiftKey) ? -1 : 1;
                buttons[(buttons.indexOf(document.activeElement as HTMLButtonElement) + step + buttons.length) % buttons.length]?.focus();
              }
            }}>
            {(["ref", "text"] as const).map(kind => <button key={kind} className="scene-nodepick-item" role="menuitem" disabled={readOnly}
              onClick={() => createInput(kind)}><span className="scene-nodepick-lead"><span className={`scene-nodepick-tile k-${kind}`}>{kind === "ref" ? "R" : "T"}</span>{kind === "ref" ? "Ref" : "Text"}</span><span className="scene-nodepick-key">{kind === "ref" ? "R" : "T"}</span></button>)}
          </div></>}
        {marquee && <div className="comfy-inside-marquee" aria-hidden style={{ left: marquee.l, top: marquee.t, width: marquee.w, height: marquee.h }} />}
        {!graph.drawable ? <p className="comfy-inside-unavailable">이 워크플로는 그릴 수 없습니다 · API 형식 JSON을 확인하세요</p> : (
          <div className="comfy-inside-graph" style={{ transform: `translate(${camera.x}px, ${camera.y}px) scale(${camera.z})` }}>
            {savedLayout?.groups?.map((group, index) => <div className="comfy-inside-group" key={index}
              style={{ left: group.x, top: group.y, width: group.w, height: group.h, borderColor: group.color, color: group.color }}><span>{group.title}</span></div>)}
            <svg className="comfy-inside-wires" aria-label="노드 연결">
              {graph.links.map((link) => {
                const from = byId.get(link.from)!, to = byId.get(link.to)!;
                const target = nodeById.get(link.to)!;
                const outputs = outputsById.get(link.from)!;
                const outputRow = outputs.findIndex((output) => output.index === link.output);
                const output = outputs[outputRow];
                const x1 = from.x + from.w, y1 = from.y + (from.collapsed ? COMFY_HEADER_HEIGHT / 2 : COMFY_HEADER_HEIGHT + (outputRow + 0.5) * COMFY_ROW_HEIGHT);
                const x2 = to.x, y2 = to.y + (to.collapsed ? COMFY_HEADER_HEIGHT / 2 : COMFY_HEADER_HEIGHT + (target.inputs.filter(comfyIsSocket).findIndex((input) => input.field === link.field) + 0.5) * COMFY_ROW_HEIGHT);
                const d = `M${x1},${y1} C${x1 + 60},${y1} ${x2 - 60},${y2} ${x2},${y2}`;
                return <g key={`${link.to}|${link.field}`}><path data-output-type={output?.type ?? "unknown"} d={d} stroke={comfyTypeColor(output?.type)} />
                  <path data-cut-key={`${link.to}|${link.field}`} className="comfy-inside-wire-hit" d={d} /></g>;
              })}
              {roleLinks.map(link => <g key={link.key}><path d={link.d} stroke={link.role === "multimodal" ? "#6ea8ff" : "#b48cff"} />
                <path className="comfy-inside-wire-hit" d={link.d} data-cut-role={link.key} /></g>)}
              {wiring && (() => { const from = inputPositions.find(node => node.id === wiring.inputNodeId)!;
                if (!from) return null;
                return <path d={`M${from.x + from.w},${from.y + COMFY_INPUT_NODE.socketY} L${wiring.x},${wiring.y}`} stroke={wiring.kind === "ref" ? "#6ea8ff" : "#b48cff"} />; })()}
              {cutStroke && <polyline className="scene-cut-stroke" points={cutStroke.map(point => `${point.x},${point.y}`).join(" ")} />}
            </svg>
            {wiring?.hit && <div className={'comfy-inside-wire-pill' + (wiring.hit.reason ? ' rejected' : '')} role="status"
              style={{ left: wiring.x + 14, top: wiring.y + 12 }}>{wiring.hit.reason || t('{field} 에 이음').replace('{field}', () => wiring.hit!.label)}</div>}
            {inputPositions.map(node => {
              const index = inputPositions.filter(item => item.kind === node.kind).findIndex(item => item.id === node.id);
              const name = comfyInputNodeName(node, index), named = comfyInputNodeNamed(node);
              const fields = roleLinks.filter(link => link.inputNodeId === node.id).map(link => link.field);
              const full = fields.join(', '), parts = fields[0]?.split('.') ?? [];
              const first = parts.length > 2 ? parts.slice(-2).join(' · ') : fields[0];
              return <section key={node.id} data-input-node={node.kind} data-input-node-id={node.id} aria-label={node.kind === "ref" ? "Ref" : "Text"}
              aria-selected={selected.has(node.id)} className={`comfy-inside-node comfy-inside-input-node ${node.kind}${selected.has(node.id) ? " selected" : ""}`}
              style={{ left: node.x, top: node.y, width: node.w, height: node.h }}>
              <header>{renaming?.id === node.id && renaming.content === content && !readOnly ? <ComfyNameEditor key={`${content}|${node.id}`}
                value={name} flushRef={editorFlushRef} onClose={() => { setRenaming(null); rootRef.current?.focus(); }} onSave={label => {
                  const live = renameLive.current;
                  if (!live.readOnly && live.content === renaming.content && live.inputPositions.some(item => item.id === node.id)) live.onRenameInput?.(node.id, label);
                }} /> : <b className="comfy-inside-input-name" title={name}>{name}</b>}
                {named && <small className="comfy-inside-input-kind">{node.kind === "ref" ? "Ref" : "Text"}</small>}
                <span className="comfy-inside-input-number">{index + 1}</span></header>
              <div className="comfy-inside-input-target" title={full || t('이은 칸 없음')}>{first ? `→ ${fields.length > 1 ? t('{field} 외 {count}').replace('{field}', () => first).replace('{count}', () => String(fields.length - 1)) : first}` : t('이은 칸 없음')}</div>
              <div className="comfy-inside-row"><span>{node.kind === "ref" ? "MEDIA" : "TEXT"}</span>
                <button data-input-output aria-label={`${node.kind === "ref" ? "Ref MEDIA" : "Text TEXT"} 출력`} className="comfy-inside-dot" /></div>
            </section>; })}
            {shown.nodes.map((node) => {
              const rect = byId.get(node.id)!;
              const outputs = outputsById.get(node.id)!;
              const nodeMeta = ownEntry(metadata, node.classType);
              const sockets = node.inputs.filter(comfyIsSocket), widgets = node.inputs.filter((input) => !comfyIsSocket(input));
              return <section key={node.id} data-node-id={node.id} aria-label={node.title} aria-selected={selected.has(node.id)}
                className={"comfy-inside-node" + (inactive.has(node.id) ? " inactive" : "") + (rect.collapsed ? " collapsed" : "") + (selected.has(node.id) ? " selected" : "") + (preview?.ids.includes(node.id) ? " dragging" : "")}
                style={{ left: rect.x, top: rect.y, width: rect.w, height: rect.collapsed ? COMFY_HEADER_HEIGHT : rect.h }}>
                <header title={node.title}>
                  {ownEntry(savedLayout?.nodes ?? {}, node.id)?.collapsed && <button className="comfy-inside-collapse"
                    aria-label={`${node.title} ${rect.collapsed ? "임시 펼치기" : "접기"}`} onClick={() => {
                      flushRef.current?.();
                      setExpanded((previous) => { const next = new Set(previous); if (next.has(node.id)) next.delete(node.id); else next.add(node.id); return next; });
                    }}>{rect.collapsed ? "▸" : "▾"}</button>}<b>{node.title}</b>{inactive.has(node.id) && <small>실행에 안 씀</small>}{(node.title !== node.classType || nodeMeta?.api_node === true)
                  && <small>{node.title !== node.classType ? node.classType + (nodeMeta?.api_node === true ? " · API" : "") : "API"}</small>}
                  {nodeMetadataNotice?.(node.classType) && <i className="comfy-metadata-dot" role="img" aria-label={nodeMetadataNotice(node.classType)} title={nodeMetadataNotice(node.classType)} />}</header>
                {!rect.collapsed && <div className="comfy-inside-body">
                {Array.from({ length: Math.max(sockets.length, outputs.length) }, (_, index) => {
                  const input = sockets[index], output = outputs[index];
                  const key = input ? `${node.id}|${input.group ?? input.field}` : "";
                  const role = roleOf(key);
                  const incoming = input?.group ? assignedMedia?.get(`${node.id}|${input.field}`) : undefined; // 밖에서 실행 때 들어갈 미디어
                  return <div className="comfy-inside-row" key={index}>
                    <div className={"comfy-inside-input" + (input?.missing && !incoming ? " empty-socket" : "") + (role ? ` exposed role-${role}` : "") + (input ? wireClass(`${node.id}|${input.field}`) : '')}
                        data-param-key={input ? `${node.id}|${input.field}` : undefined} data-role-key={key || undefined}>{input && <>
                        <button className="comfy-inside-dot" aria-label={`${input.field} 밖으로 내보내기`}
                          data-input-key={key} data-physical-key={`${node.id}|${input.field}`}
                          aria-disabled={readOnly || undefined}
                          aria-pressed={!!role} aria-description={`${socketDescription(key, `${node.id}|${input.field}`)} · ${role ?? "역할 없음"}`}
                          onPointerDown={event => { if (!cutActive.current && event.button !== 1) event.stopPropagation(); }}
                          onKeyDown={event => socketKeys(event, key, `${node.id}|${input.field}`)}
                          title={`R: Ref 잇기/떼기 · T: Text 잇기/떼기${input.link ? " · 먼저 Y 로 선을 끊으세요" : ""}`}
                          style={role ? undefined : { background: comfyTypeColor(input.definition?.autogrow?.type ?? input.definition?.type ?? nodeMeta?.input_types[input.field]) }} />
                        <span title={incoming ? `밖에서 연결 — ${incoming}` : undefined}>{input.field}{incoming ? ` · ${incoming}` : input.missing ? " · 빈 칸" : ""}</span></>}</div>
                    {output && <div className="comfy-inside-output" title={output.type ?? "종류 정보 없음"}>
                      <span>{output.name || `출력 ${output.index + 1}`}</span><i className="comfy-inside-socket" style={{ background: comfyTypeColor(output.type) }} />
                    </div>}
                  </div>;
                })}
                {widgets.map((input) => {
                  const key = input ? `${node.id}|${input.field}` : "";
                  const scalar = !!input && !input.link && (comfyEditableValue(input.value) || !!input.definition?.widget || (input.missing && input.definition?.type === "STRING"));
                  const media = !!input && comfyMediaInput(node, input.field);
                  const driven = ownEntry(drivenValues, key);
                  const value = input && (driven ?? ownEntry(paramValues ?? {}, key) ?? input.value ?? input.definition?.default);
                  const candidate = paramByKey.get(key);
                  const missingRequired = input.missing && input.definition?.required && driven === undefined && ownEntry(paramValues ?? {}, key) === undefined;
                  const role = roleOf(key);
                  const multiline = comfyMultiline(input.field, input.value, input.definition?.type ?? nodeMeta?.input_types[input.field]);
                  return <div key={key} className={"comfy-inside-widget" + (multiline ? " multiline" : "")}>
                    <div data-param-key={key} className={"comfy-inside-input" + (role ? ` exposed role-${role}` : changed.has(key) ? " changed" : "") + (missingRequired ? " need" : "") + wireClass(key)}>
                      {input && <><button className="comfy-inside-dot" aria-label={`${input.field} 밖으로 내보내기`} aria-pressed={!!role}
                          data-input-key={key} data-physical-key={key} aria-description={`${socketDescription(key)} · ${role ?? "역할 없음"}`}
                          aria-disabled={readOnly || undefined}
                          onPointerDown={event => { if (!cutActive.current && event.button !== 1) event.stopPropagation(); }}
                          onKeyDown={event => socketKeys(event, key)}
                          onClick={() => { if (!readOnly && scalar && !media && comfyOptionType(candidate?.inputType) && (candidates || exposed.has(key))) chooseRole(key, (comfyRoleBindings({ inputBindingVersion }) ? role === "option" : exposed.has(key)) ? undefined : "option", !comfyRoleBindings({ inputBindingVersion }) ? true : undefined); }}
                          title={readOnly ? "보기 모드" : "왼쪽 클릭 → Option · R: Ref 잇기/떼기 · T: Text 잇기/떼기"} />
                        <span title={`${input.field}${input.link ? "" : `: ${rawNumberLabels.get(`${node.id}|${input.field}`) ?? comfyValueLabel(value)}`}`}>
                          <label>{input.field}</label>{!input.link && (editing === key && !readOnly && driven === undefined && scalar && !media
                            ? <ComfyValueEditor key={`${key}|${content}`} value={(value ?? candidate?.choices?.[0] ?? (input.definition?.type === "BOOLEAN" ? false : ["INT", "FLOAT"].includes(input.definition?.type ?? "") ? 0 : "")) as Value} choices={candidate?.choices}
                              saveInitial={input.missing && ownEntry(paramValues ?? {}, key) === undefined}
                              integer={(input.definition?.type ?? nodeMeta?.input_types[input.field]) === "INT"} multiline={multiline || textKeys.has(key)}
                              flushRef={editorFlushRef} onSave={(next) => onEdit(key, next)} onClose={() => setEditing(null)} />
                            : <button className={"comfy-inside-value" + (multiline ? " comfy-inside-multiline" : "")} disabled={readOnly || !scalar || media || driven !== undefined || (input.missing && ownEntry(paramValues ?? {}, key) === undefined && !verified(key))}
                              onClick={() => setEditing(key)} title={driven !== undefined ? "연결된 텍스트 — 연결을 끊으면 수동값을 다시 씁니다" : undefined}>
                              {driven !== undefined ? "연결된 텍스트 · " : ""}{missingRequired ? <><b className="comfy-inside-need">값 입력 필요</b>{value === undefined ? null : <i className="comfy-inside-need-default">{" · " + comfyValueLabel(value)}</i>}</> : rawNumberLabels.get(`${node.id}|${input.field}`) ?? comfyValueLabel(value)}</button>)}
                        </span></>}
                      {changed.has(key) && <button className="comfy-inside-reset" aria-label={`${input.field} 파일 값으로 되돌리기`}
                        disabled={readOnly} onClick={() => onEdit(key)}>↺</button>}
                    </div>
                  </div>;
                })}
                </div>}
              </section>;
            })}
          </div>
        )}
      </div>
    </div>
  );
}
