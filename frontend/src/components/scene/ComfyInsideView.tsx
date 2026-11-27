import { useEffect, useLayoutEffect, useMemo, useRef, useState, type MutableRefObject } from "react";
import { backgroundBlockCount, isTypingTarget, useKeyOwner, useModalFocus } from "../../lib/keyGate";
import { ownEntry } from "../../lib/ownEntry";
import {
  COMFY_HEADER_HEIGHT, COMFY_ROW_HEIGHT, comfyContentKey, comfySavedLayout, comfyPositionedNodes, comfyMultiline, comfyLayoutShape, comfyOutputs, comfyTypeColor,
  comfyChangedKeys, comfyUnappliedValueKeys, comfyDisplayOrder, comfyActiveGraph, comfyIsSocket, comfyEditableValue, comfyMediaInput, comfyOptionType, comfyValueLabel, layoutComfyWorkflow, parseComfyWorkflow, type ComfyMetadata, type ComfyInputRole,
} from "../../lib/comfyWorkflow";
import { COMFY_DYNAMIC_INPUTS_FEATURE, hubHasFeature } from "../../lib/hubFeatures";
import { ComfyNumberInput } from "./cards/ComfyCard";
import type { ComfyParamCandidate } from "../../lib/comfyApi";
import type { SceneComfyCfg } from "../../lib/scenes";
import { comfyMultimodalCandidates, comfyTextDriveKeys, comfyTextKeys } from "../../lib/sceneEdges";

type Value = string | number | boolean;
const EMPTY_DRIVEN_VALUES: Record<string, Value> = {};
type FlushRef = MutableRefObject<(() => void) | null>;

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
      }}>{choices.map((item) => <option key={String(item)} value={String(item)}>{item}</option>)}</select>
      : typeof value === "number" ? <ComfyNumberInput label="값 편집" value={draft as number} onChange={(next) => {
        if (!integer || Number.isInteger(next)) change(next);
      }} onBlur={() => finish(true)} />
      : multiline ? <textarea aria-label="값 편집" value={String(draft)} onChange={(event) => change(event.target.value)} />
      : <input aria-label="값 편집" value={String(draft)} onChange={(event) => change(event.target.value)} />}
  </div>;
}

export function ComfyInsideView({ sceneName, workflowName, content, metadata, candidates, params, paramExposed, paramValues, inputRoles, inputBindingVersion,
  drivenValues = EMPTY_DRIVEN_VALUES, assignedMedia, readOnly = false, flushRef, insideLayout, layoutNotice, fitEpoch = 0, onMoveNodes, onImportFile, onResetLayout, onEdit, onRole, onUndo, onRedo, onExit }: {
  fitEpoch?: number;
  insideLayout?: SceneComfyCfg["insideLayout"];
  layoutNotice?: string;
  onMoveNodes?: (positions: Record<string, { x: number; y: number }>) => void;
  onImportFile?: (file: File) => void;
  onResetLayout?: () => void;
  sceneName: string;
  workflowName: string;
  content: string;
  metadata: ComfyMetadata;
  paramExposed?: string[];
  paramValues?: Record<string, string | number | boolean>;
  params?: SceneComfyCfg["params"];
  inputRoles?: SceneComfyCfg["inputRoles"];
  inputBindingVersion?: number;
  onRole: (key: string, role: ComfyInputRole | "option" | undefined, param?: NonNullable<SceneComfyCfg["params"]>[number], optionOnly?: true) => void;
  /** undefined = /parse 응답 전 — 그동안 점은 잠근다(칸 이름·선택지 없이 노출되지 않게). */
  candidates?: ComfyParamCandidate[];
  drivenValues?: Record<string, Value>;
  /** 밖에서 Multimodal 로 이어 실행 때 묶음에 들어갈 칸("<노드>|<전체 경로>") → 미디어 이름 — 실행 배정(comfyMediaAssignment)과 같은 칸. 보기 전용. */
  assignedMedia?: ReadonlyMap<string, string>;
  readOnly?: boolean;
  flushRef: FlushRef;
  onEdit: (key: string, value?: Value) => void;
  onUndo: () => void;
  onRedo: () => void;
  onExit: () => void;
}) {
  const rootRef = useRef<HTMLDivElement>(null);
  const viewportRef = useRef<HTMLDivElement>(null);
  useKeyOwner();
  useModalFocus(rootRef);
  const graph = useMemo(() => {
    const active = comfyActiveGraph(parseComfyWorkflow(content), metadata, { ...paramValues, ...drivenValues });
    if (!assignedMedia?.size) return active;
    // ComfyUI 처럼 — 묶음 끝 빈 칸에 밖에서 들어갈 미디어가 있으면 그 칸부터 들어갈 만큼 줄을 잇고, 그 아래 빈 칸 하나(보기용 줄, 저장 안 함)
    return { ...active, nodes: active.nodes.map(node => ({ ...node, inputs: node.inputs.flatMap(input => {
      const names = input.definition?.autogrow?.names;
      if (!input.group || !input.missing || !names || !assignedMedia.has(`${node.id}|${input.field}`)) return [input];
      let index = names.indexOf(input.field.slice(input.group.length + 1));
      if (index < 0) return [input];
      const rows = [];
      for (; index < names.length && assignedMedia.has(`${node.id}|${input.group}.${names[index]}`); index++)
        rows.push({ ...input, field: `${input.group}.${names[index]}` });
      if (index < names.length) rows.push({ ...input, field: `${input.group}.${names[index]}` });
      return rows;
    }) })) };
  }, [content, metadata, paramValues, drivenValues, assignedMedia]);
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
      const positions = savedLayout ? {} : Object.fromEntries(positioned.map((item) => [item.id, { x: item.x, y: item.y }]));
      for (const id of moving.ids) { // 고른 노드 모두 한 번에 — 저장·되돌리기 한 번
        Object.defineProperty(positions, id, { enumerable: true, configurable: true, writable: true,
          value: { x: moving.from[id].x + moving.dx, y: moving.from[id].y + moving.dy } });
      }
      onMoveNodes?.(positions);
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
  const changed = new Set(comfyChangedKeys(graph, paramValues, inputBindingVersion === 2 ? [...(paramExposed || []), ...Object.keys(inputRoles || {})] : paramExposed));
  const [editing, setEditing] = useState<string | null>(null);
  const [menu, setMenu] = useState<{ key: string; field: string; media: boolean; scalar: boolean; dynamic?: boolean; injectable?: boolean; x: number; y: number; anchor: HTMLButtonElement } | null>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const closeMenu = () => { menu?.anchor.focus(); setMenu(null); };
  useLayoutEffect(() => { (menuRef.current?.querySelector<HTMLButtonElement>("button:not(:disabled)") ?? menuRef.current)?.focus(); }, [menu]);
  useEffect(() => { setMenu(null); }, [content, readOnly]);
  useEffect(() => {
    if (!menu) return;
    const close = (event: PointerEvent) => { if (!menuRef.current?.contains(event.target as Node)) setMenu(null); };
    document.addEventListener("pointerdown", close, true);
    return () => document.removeEventListener("pointerdown", close, true);
  }, [menu]);
  // 끌기·확대는 매 프레임 다시 그리므로, 그래프에서 나오는 표는 내용이 바뀔 때만 만든다.
  const outputsById = useMemo(() => new Map(graph.nodes.map((node) => [node.id, comfyOutputs(node, graph, metadata)])), [graph, metadata]);
  const shown = useMemo(() => comfyDisplayOrder(graph, metadata), [graph, metadata]); // 그리는 칸 순서만 ComfyUI 처럼
  const nodeById = useMemo(() => new Map(shown.nodes.map((node) => [node.id, node])), [shown]);
  // /parse 는 왔는데 노드 정보가 비었다 = 허브가 ComfyUI 에서 노드 정의를 못 받았다(꺼짐·연결 안 됨) — 종류·목록·선 색이 빠진다
  const noComfyInfo = !!candidates && graph.drawable && graph.nodes.length > 0 && !Object.keys(metadata).length;
  const { paramByKey, textKeys } = useMemo(() => {
    const candidateByKey = new Map<string, ComfyParamCandidate>();
    for (const item of candidates ?? []) {
      const key = `${item.node_id}|${item.field}`;
      if (!candidateByKey.has(key)) candidateByKey.set(key, item);
    }
    const paramByKey = new Map((params ?? []).map((param) => [param.key, param]));
    for (const node of graph.nodes) for (const input of node.inputs) {
      if (comfyIsSocket(input) || (!comfyEditableValue(input.value) && !input.definition?.widget) || comfyMediaInput(node, input.field)) continue;
      const key = `${node.id}|${input.field}`;
      const candidate = candidateByKey.get(key) ?? paramByKey.get(key);
      paramByKey.set(key, { key, label: candidate?.label ?? input.field,
        type: candidate?.type ?? (input.definition?.type === "BOOLEAN" || typeof input.value === "boolean" ? "bool"
          : ["INT", "FLOAT"].includes(input.definition?.type ?? "") || typeof input.value === "number" ? "number" : "text"),
        choices: (input.definition?.options?.map(option => option.key) ?? input.definition?.choices ?? candidate?.choices)?.filter(comfyEditableValue), inputType: input.definition?.type ?? ownEntry(metadata, node.classType)?.input_types[input.field] });
    }
    return { paramByKey, textKeys: inputBindingVersion === 2 ? comfyTextKeys({ content, params, inputRoles, inputBindingVersion, paramValues }) : comfyTextDriveKeys([...paramByKey.values()], content) };
  }, [graph, params, candidates, content, metadata, inputRoles, inputBindingVersion, paramValues]);
  const roleOf = (key: string, media: boolean): ComfyInputRole | "option" | undefined => inputBindingVersion === 2
    ? inputRoles?.[key] ?? (exposed.has(key) ? "option" : undefined)
    : exposed.has(key) ? media ? "multimodal" : textKeys.has(key) ? "prompt" : "option" : undefined;
  const chooseRole = (key: string, role: ComfyInputRole | "option" | undefined, optionOnly?: true) => {
    flushRef.current?.();
    if (optionOnly) onRole(key, role, paramByKey.get(key), true);
    else onRole(key, role, paramByKey.get(key));
  };
  const multimodalKeys = useMemo(() => new Set(comfyMultimodalCandidates({ content, paramValues: { ...paramValues, ...drivenValues } }, metadata).map(slot => slot.key)),
    [content, paramValues, drivenValues, metadata]);
  const inactiveDestinationReason = "현재 활성 입력 목적이 아닙니다";
  const roleReason = (role: ComfyInputRole | "option") => {
    if (!menu) return "";
    if (readOnly) return "보기 모드";
    if (roleOf(menu.key, menu.media) === role) return ""; // 메타 실패 때도 저장된 역할은 직접 해제 가능
    if (role === "multimodal") {
      if (!menu.media && !menu.dynamic) return "빈 미디어 칸·허용 묶음·기존 로더 파일 칸만 지원";
      if (menu.dynamic && !menu.injectable) return "이 미디어 입력은 지원하지 않습니다";
      if (!multimodalKeys.has(menu.key)) return inactiveDestinationReason;
      return menu.dynamic && !hubHasFeature(COMFY_DYNAMIC_INPUTS_FEATURE) ? "허브의 동적 입력 지원이 필요합니다" : "";
    }
    const [nodeId, field] = menu.key.split("|");
    const definition = graph.nodes.find(node => node.id === nodeId)?.inputs.find(input => input.field === field)?.definition;
    if (menu.media || definition?.upload) return "파일 칸";
    if (menu.dynamic) return "미디어 입력 칸";
    if (!menu.scalar) return "편집할 수 없는 값";
    if (role === "prompt") return paramByKey.get(menu.key)?.inputType === "STRING" && paramByKey.get(menu.key)?.type === "text" && !paramByKey.get(menu.key)?.choices?.length ? "" : "STRING 글 칸 정의 필요";
    const type = paramByKey.get(menu.key)?.inputType;
    if (!comfyOptionType(type)) return "지원하지 않는 칸 종류";
    return !candidates && !exposed.has(menu.key) ? "칸 정보를 불러오는 중" : "";
  };
  const unappliedValues = useMemo(() => comfyUnappliedValueKeys(content, paramValues ?? {}, metadata), [content, paramValues, metadata]);
  const unavailableRoles = Object.entries(inputRoles ?? {}).filter(([key, role]) => !(role === "prompt" ? textKeys : multimodalKeys).has(key)).map(([key]) => key);
  const openRoleMenu = (anchor: HTMLButtonElement, details: Omit<NonNullable<typeof menu>, "anchor" | "x" | "y">, x: number, y: number) => {
    flushRef.current?.();
    setMenu({ ...details, anchor, x: Math.max(0, Math.min(x, window.innerWidth - 275)), y: Math.max(0, Math.min(y, window.innerHeight - 150)) });
  };
  const exit = () => { flushRef.current?.(); onExit(); };

  useLayoutEffect(() => {
    const viewport = viewportRef.current;
    if (!viewport || !nodes.length || drag.current?.nodes) return;
    const minX = Math.min(...nodes.map((node) => node.x)), minY = Math.min(...nodes.map((node) => node.y));
    const width = Math.max(...nodes.map((node) => node.x + node.w)) - minX;
    const height = Math.max(...nodes.map((node) => node.y + (node.collapsed ? COMFY_HEADER_HEIGHT : node.h))) - minY;
    const fit = () => {
      if (drag.current?.nodes) return false;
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
  }, [nodeSetKey, fitEpoch, metadata, content]); // 저장값·옵션만 바뀌면 카메라를 유지하고, 새 API·메타는 다시 맞춘다. fitEpoch = 보드가 가져오기·자동 배치를 실제로 적용했을 때만 오른다(끌어 옮기기는 맞추지 않는다)

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (menu) return;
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
          event.preventDefault(); event.stopPropagation(); setSelected(new Set(nodes.map((node) => node.id))); return;
        }
        if (key === "z" || key === "y") {
          event.preventDefault(); event.stopPropagation();
          if (!readOnly) { if (key === "y" || event.shiftKey) onRedo(); else onUndo(); }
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
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  useEffect(() => {
    const viewport = viewportRef.current;
    if (!viewport) return;
    const onWheel = (event: WheelEvent) => {
      event.stopPropagation();
      // 긴 글 칸만 제 스크롤 — 초점 받은 숫자 칸은 기본 동작에 맡기면 휠로 값이 바뀐다(바깥 보드와 같게 막는다)
      if (event.target instanceof Element && event.target.closest(".comfy-inside-editor textarea, .comfy-inside-multiline")) return;
      event.preventDefault();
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
        <button disabled={readOnly} onClick={() => fileRef.current?.click()}>ComfyUI 배치 가져오기</button>
        <button disabled={readOnly || !insideLayout} title={insideLayout ? undefined : "저장된 노드 자리가 없습니다"}
          onClick={() => { flushRef.current?.(); onResetLayout?.(); }}>자동 배치</button>
        <span className="comfy-inside-hint">빈 곳을 끌면 범위 선택 · 노드를 끌면 옮기고 자리는 카드에 저장 · 가운데 단추로 화면 이동 · Ctrl+Z 되돌리기</span>
        <button className="comfy-inside-exit" onClick={exit}>↑ 밖으로</button><kbd>U</kbd>
      </nav>
      {layoutNotice && <p className="comfy-inside-notice comfy-inside-layout-notice" role="status">{layoutNotice}</p>}
      {noComfyInfo && <p className="comfy-inside-notice" role="status">
        ComfyUI 노드 정보를 받지 못해 칸 종류·목록·선 색이 빠졌습니다 · ComfyUI 를 켠 뒤 다시 들어오고, 바깥 카드 칸의 목록은 ↻ 로 다시 받으세요
      </p>}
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
        {unavailableRoles.map(key => <button key={key} className="comfy-inside-invalid-role" title={inactiveDestinationReason} onClick={event => {
          const rect = event.currentTarget.getBoundingClientRect();
          openRoleMenu(event.currentTarget, { key, field: key.split("|")[1], media: false, scalar: false }, rect.left, rect.bottom);
        }}>{key} · {inputRoles?.[key] === "prompt" ? "Prompt" : "Multimodal"}</button>)}
      </div>}
      {menu && <div ref={menuRef} tabIndex={-1} className="comfy-inside-role-menu" role="menu" aria-label={`${menu.field} 역할`}
        style={{ left: menu.x, top: menu.y }} onPointerDown={event => event.stopPropagation()}
        onContextMenu={event => { event.preventDefault(); event.stopPropagation(); }}
        onKeyDown={event => {
          event.stopPropagation();
          if (event.key === "Escape" || event.key === "Tab") { event.preventDefault(); closeMenu(); return; }
          if (event.key === "Enter" || event.key === " ") { event.preventDefault(); (document.activeElement as HTMLButtonElement)?.click(); return; }
          const buttons = [...event.currentTarget.querySelectorAll<HTMLButtonElement>("button:not(:disabled)")];
          if (["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) {
            event.preventDefault();
            const at = buttons.indexOf(document.activeElement as HTMLButtonElement);
            const next = event.key === "Home" ? 0 : event.key === "End" ? buttons.length - 1
              : (at + (event.key === "ArrowDown" ? 1 : -1) + buttons.length) % buttons.length;
            buttons[next]?.focus();
          }
        }}>
        <small>{menu.field} · #{menu.key.split("|")[0]}{unavailableRoles.includes(menu.key) ? ` · ${inactiveDestinationReason}` : ""}</small>
        {(["multimodal", "prompt", "option"] as const).map(role => {
          const label = role === "multimodal" ? "Multimodal" : role === "prompt" ? "Prompt" : "Option";
          const reason = roleReason(role), current = roleOf(menu.key, menu.media) === role;
          return <button key={role} role="menuitemradio" aria-checked={current} disabled={!!reason} title={reason || (current ? "다시 고르면 해제" : undefined)}
            className={`role-${role}`} onClick={() => { chooseRole(menu.key, current ? undefined : role, role === "option" && inputBindingVersion !== 2 ? true : undefined); closeMenu(); }}>
            <i /><b>{label}</b>
          </button>;
        })}
      </div>}
      <div className="comfy-inside-viewport" ref={viewportRef}
        onPointerDown={(event) => {
          if (event.button !== 0 && event.button !== 1) return;
          // 캔버스처럼(Jay 11-27): 가운데 = 화면 이동(노드 위에서도 — 1C 독립 리뷰 지적 6) · 왼쪽 + 노드 몸통 = 고르기·끌기 ·
          //  왼쪽 + 빈 곳 = 범위 선택. 단추·값 칸·글 칸 위의 왼쪽 누름은 그것의 동작.
          const el = event.target as Element;
          if (el.closest(event.button === 0 ? "button, input, select, textarea" : "input, select, textarea")) return;
          flushRef.current?.();
          event.preventDefault();
          event.stopPropagation();
          const start = { id: event.pointerId, x: event.clientX, y: event.clientY, target: event.currentTarget };
          const add = event.shiftKey || event.ctrlKey || event.metaKey;
          const nodeId = event.button === 0 ? (el.closest(".comfy-inside-node") as HTMLElement | null)?.dataset.nodeId : undefined;
          if (nodeId !== undefined) {
            if (add) { // Shift/Ctrl+클릭 = 고르기 더하기·빼기(끌지 않음)
              setSelected((prev) => { const next = new Set(prev); if (next.has(nodeId)) next.delete(nodeId); else next.add(nodeId); return next; });
              return;
            }
            const ids = selected.has(nodeId) ? [...selected].filter((id) => byId.has(id)) : [nodeId];
            if (!selected.has(nodeId)) setSelected(new Set([nodeId]));
            if (readOnly) return; // 보기 모드는 고르기만
            event.currentTarget.setPointerCapture(event.pointerId);
            drag.current = { ...start, nodes: { ids, from: Object.fromEntries(ids.map((id) => [id, { x: byId.get(id)!.x, y: byId.get(id)!.y }])),
              dx: 0, dy: 0, moved: false } };
            return;
          }
          event.currentTarget.setPointerCapture(event.pointerId);
          if (event.button === 1) { drag.current = start; return; }
          const rect = event.currentTarget.getBoundingClientRect();
          drag.current = { ...start, box: { sx: event.clientX - rect.left, sy: event.clientY - rect.top, base: add ? new Set(selected) : new Set() } };
        }}
        onPointerMove={(event) => {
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
            prev.x = event.clientX; prev.y = event.clientY;
            setCamera((camera) => ({ ...camera, x: camera.x + dx, y: camera.y + dy }));
          }
        }}
        onPointerUp={(event) => {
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
              const hit = nodes.filter((node) => node.x < gr && node.x + node.w > gl && node.y < gb
                && node.y + (node.collapsed ? COMFY_HEADER_HEIGHT : node.h) > gt).map((node) => node.id);
              setSelected(new Set([...prev.box.base, ...hit]));
            }
          }
          finishDrag(true);
        }}
        onPointerCancel={(event) => { if (drag.current?.id === event.pointerId) finishDrag(false); }}
        onLostPointerCapture={(event) => { if (drag.current?.id === event.pointerId) finishDrag(false); }}>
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
                return <path key={`${link.to}|${link.field}`} data-output-type={output?.type ?? "unknown"}
                  d={`M${x1},${y1} C${x1 + 60},${y1} ${x2 - 60},${y2} ${x2},${y2}`}
                  stroke={comfyTypeColor(output?.type)} />;
              })}
            </svg>
            {shown.nodes.map((node) => {
              const rect = byId.get(node.id)!;
              const outputs = outputsById.get(node.id)!;
              const nodeMeta = ownEntry(metadata, node.classType);
              const sockets = node.inputs.filter(comfyIsSocket), widgets = node.inputs.filter((input) => !comfyIsSocket(input));
              return <section key={node.id} data-node-id={node.id} aria-label={node.title} aria-selected={selected.has(node.id)}
                className={"comfy-inside-node" + (rect.collapsed ? " collapsed" : "") + (selected.has(node.id) ? " selected" : "") + (preview?.ids.includes(node.id) ? " dragging" : "")}
                style={{ left: rect.x, top: rect.y, width: rect.w, height: rect.collapsed ? COMFY_HEADER_HEIGHT : rect.h }}>
                <header title={node.title}>
                  {ownEntry(savedLayout?.nodes ?? {}, node.id)?.collapsed && <button className="comfy-inside-collapse"
                    aria-label={`${node.title} ${rect.collapsed ? "임시 펼치기" : "접기"}`} onClick={() => {
                      flushRef.current?.();
                      setExpanded((previous) => { const next = new Set(previous); if (next.has(node.id)) next.delete(node.id); else next.add(node.id); return next; });
                    }}>{rect.collapsed ? "▸" : "▾"}</button>}<b>{node.title}</b>{(node.title !== node.classType || nodeMeta?.api_node === true)
                  && <small>{node.title !== node.classType ? node.classType + (nodeMeta?.api_node === true ? " · API" : "") : "API"}</small>}</header>
                {!rect.collapsed && <div className="comfy-inside-body">
                {Array.from({ length: Math.max(sockets.length, outputs.length) }, (_, index) => {
                  const input = sockets[index], output = outputs[index];
                  const key = input ? `${node.id}|${input.group ?? input.field}` : "";
                  const role = roleOf(key, false);
                  const dynamic = !!input && (!!input.group || !!input.missing);
                  const menuDetails = { key, field: input?.group ?? input?.field ?? "", media: false, scalar: false, dynamic, injectable: input?.injectable };
                  const incoming = input?.group ? assignedMedia?.get(`${node.id}|${input.field}`) : undefined; // 밖에서 실행 때 들어갈 미디어
                  return <div className="comfy-inside-row" key={index}>
                    <div className={"comfy-inside-input" + (input?.missing && !incoming ? " empty-socket" : "") + (role ? ` exposed role-${role}` : "")}
                        data-param-key={input ? `${node.id}|${input.field}` : undefined} data-role-key={key || undefined}>{input && <>
                        {dynamic || role ? <button className="comfy-inside-dot" aria-label={`${input.group ?? input.field} 밖으로 내보내기`}
                          aria-pressed={!!role} aria-haspopup="menu" onPointerDown={event => { if (event.button !== 1) event.stopPropagation(); }}
                          onContextMenu={event => { event.preventDefault(); event.stopPropagation(); openRoleMenu(event.currentTarget, menuDetails, event.clientX, event.clientY); }}
                          onKeyDown={event => {
                            if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) {
                              event.preventDefault(); event.stopPropagation(); const rect = event.currentTarget.getBoundingClientRect();
                              openRoleMenu(event.currentTarget, menuDetails, rect.right, rect.bottom);
                            }
                          }} title="우클릭 → Multimodal" /> : <i className="comfy-inside-socket"
                          style={{ background: comfyTypeColor(input.definition?.type ?? nodeMeta?.input_types[input.field]) }} />}
                        <span title={incoming ? `밖에서 연결 — ${incoming}` : undefined}>{input.field}{incoming ? ` · ${incoming}` : input.missing ? " · 빈 칸" : ""}</span></>}</div>
                    {output && <div className="comfy-inside-output" title={output.type ?? "종류 정보 없음"}>
                      <span>{output.name || `출력 ${output.index + 1}`}</span><i className="comfy-inside-socket" style={{ background: comfyTypeColor(output.type) }} />
                    </div>}
                  </div>;
                })}
                {widgets.map((input) => {
                  const key = input ? `${node.id}|${input.field}` : "";
                  const scalar = !!input && !input.link && (comfyEditableValue(input.value) || !!input.definition?.widget);
                  const media = !!input && comfyMediaInput(node, input.field);
                  const driven = ownEntry(drivenValues, key);
                  const value = input && (driven ?? ownEntry(paramValues ?? {}, key) ?? input.value ?? input.definition?.default);
                  const candidate = paramByKey.get(key);
                  const missingRequired = input.missing && input.definition?.required && driven === undefined && ownEntry(paramValues ?? {}, key) === undefined;
                  const role = roleOf(key, media);
                  const openMenu = (anchor: HTMLButtonElement, x: number, y: number) => {
                    openRoleMenu(anchor, { key, field: input.field, media, scalar }, x, y);
                  };
                  const multiline = comfyMultiline(input.field, input.value, input.definition?.type ?? nodeMeta?.input_types[input.field]);
                  return <div key={key} className={"comfy-inside-widget" + (multiline ? " multiline" : "")}>
                    <div data-param-key={key} className={"comfy-inside-input" + (role ? ` exposed role-${role}` : changed.has(key) ? " changed" : "")}>
                      {input && <><button className="comfy-inside-dot" aria-label={`${input.field} 밖으로 내보내기`} aria-pressed={!!role} aria-haspopup="menu"
                          onPointerDown={event => { if (event.button !== 1) event.stopPropagation(); }}
                          onContextMenu={event => { event.preventDefault(); event.stopPropagation(); openMenu(event.currentTarget, event.clientX, event.clientY); }}
                          onKeyDown={event => {
                            if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) {
                              event.preventDefault(); event.stopPropagation(); const rect = event.currentTarget.getBoundingClientRect(); openMenu(event.currentTarget, rect.right, rect.bottom);
                            }
                          }}
                          disabled={(!scalar && !role) || (!media && !candidates && !role)} onClick={() => { if (!readOnly && scalar && !media && comfyOptionType(candidate?.inputType) && (candidates || exposed.has(key))) chooseRole(key, (inputBindingVersion === 2 ? role === "option" : exposed.has(key)) ? undefined : "option", inputBindingVersion !== 2 ? true : undefined); }}
                          title={readOnly ? "보기 모드" : !scalar ? "이 값은 편집·역할을 설정할 수 없습니다" : media ? "우클릭 → Multimodal" : "왼쪽 클릭 → Option · 우클릭 → 역할 고르기"} />
                        <span title={`${input.field}${input.link ? "" : `: ${comfyValueLabel(value)}`}`}>
                          <label>{input.field}</label>{!input.link && (editing === key && !readOnly && driven === undefined && scalar && !media
                            ? <ComfyValueEditor key={`${key}|${content}`} value={(value ?? candidate?.choices?.[0] ?? (input.definition?.type === "BOOLEAN" ? false : ["INT", "FLOAT"].includes(input.definition?.type ?? "") ? 0 : "")) as Value} choices={candidate?.choices}
                              saveInitial={input.missing && ownEntry(paramValues ?? {}, key) === undefined}
                              integer={(input.definition?.type ?? nodeMeta?.input_types[input.field]) === "INT"} multiline={multiline || textKeys.has(key)}
                              flushRef={editorFlushRef} onSave={(next) => onEdit(key, next)} onClose={() => setEditing(null)} />
                            : <button className={"comfy-inside-value" + (multiline ? " comfy-inside-multiline" : "")} disabled={readOnly || !scalar || media || driven !== undefined}
                              onClick={() => setEditing(key)} title={driven !== undefined ? "연결된 텍스트 — 연결을 끊으면 수동값을 다시 씁니다" : undefined}>
                              {driven !== undefined ? "연결된 텍스트 · " : ""}{missingRequired ? `값 입력 필요${value === undefined ? "" : " · " + comfyValueLabel(value)}` : comfyValueLabel(value)}</button>)}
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
