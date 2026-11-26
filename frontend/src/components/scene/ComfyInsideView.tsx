import { useEffect, useLayoutEffect, useMemo, useRef, useState, type MutableRefObject } from "react";
import { backgroundBlockCount, isTypingTarget, useKeyOwner, useModalFocus } from "../../lib/keyGate";
import { ownEntry } from "../../lib/ownEntry";
import {
  COMFY_HEADER_HEIGHT, COMFY_ROW_HEIGHT, comfyContentKey, comfySavedLayout, comfyPositionedNodes, comfyMultiline, comfyLayoutShape, comfyOutputs, comfyTypeColor,
  comfyChangedKeys, comfyDisplayOrder, comfyEditableValue, comfyMediaInput, comfyValueLabel, layoutComfyWorkflow, parseComfyWorkflow, type ComfyMetadata,
} from "../../lib/comfyWorkflow";
import { ComfyNumberInput } from "./cards/ComfyCard";
import type { ComfyParamCandidate } from "../../lib/comfyApi";
import type { SceneComfyCfg } from "../../lib/scenes";
import { comfyTextDriveKeys } from "../../lib/sceneEdges";

type Value = string | number | boolean;
type FlushRef = MutableRefObject<(() => void) | null>;

function ComfyValueEditor({ value, choices, integer, multiline, flushRef, onSave, onClose }: {
  value: Value; choices?: (string | number)[] | null; integer: boolean; multiline: boolean;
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
    if (save && current.current !== value) onSave(current.current);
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

export function ComfyInsideView({ sceneName, workflowName, content, metadata, candidates, params, paramExposed, paramValues,
  drivenValues = {}, readOnly = false, flushRef, insideLayout, layoutNotice, onMoveNodes, onImportFile, onResetLayout, onEdit, onExpose, onUndo, onRedo, onExit }: {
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
  /** undefined = /parse 응답 전 — 그동안 점은 잠근다(칸 이름·선택지 없이 노출되지 않게). */
  candidates?: ComfyParamCandidate[];
  drivenValues?: Record<string, Value>;
  readOnly?: boolean;
  flushRef: FlushRef;
  onEdit: (key: string, value?: Value) => void;
  onExpose: (paramExposed: string[], params: NonNullable<SceneComfyCfg["params"]>) => void;
  onUndo: () => void;
  onRedo: () => void;
  onExit: () => void;
}) {
  const rootRef = useRef<HTMLDivElement>(null);
  const viewportRef = useRef<HTMLDivElement>(null);
  useKeyOwner();
  useModalFocus(rootRef);
  const graph = useMemo(() => parseComfyWorkflow(content), [content]);
  const { shape, layoutKey } = useMemo(() => {
    const shape = comfyLayoutShape(graph, metadata);
    return { shape, layoutKey: JSON.stringify(shape) };
  }, [graph, metadata]);
  const layoutCache = useRef<{ key: string; nodes: ReturnType<typeof layoutComfyWorkflow> } | null>(null);
  if (layoutCache.current?.key !== layoutKey) layoutCache.current = { key: layoutKey, nodes: layoutComfyWorkflow(shape) };
  const contentKey = useMemo(() => comfyContentKey(content), [content]);
  const savedLayout = useMemo(() => comfySavedLayout(insideLayout, contentKey), [insideLayout, contentKey]);
  const savedLayoutKey = JSON.stringify(savedLayout);
  const collapseKey = JSON.stringify(Object.entries(savedLayout?.nodes ?? {}).filter(([, node]) => node.collapsed).map(([id]) => id));
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [preview, setPreview] = useState<{ nodeId: string; x: number; y: number } | null>(null);
  const positioned = comfyPositionedNodes(layoutCache.current.nodes, savedLayout);
  const nodes = positioned.map((node) => ({ ...node, collapsed: "collapsed" in node && node.collapsed && !expanded.has(node.id),
    ...(preview?.nodeId === node.id ? { x: preview.x, y: preview.y } : {}) }));
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const [camera, setCamera] = useState({ x: 36, y: 36, z: 1 });
  const drag = useRef<{ id: number; x: number; y: number; target: HTMLElement;
    node?: { id: string; x: number; y: number; dx: number; dy: number; moved: boolean } } | null>(null);
  const editorFlushRef = useRef<(() => void) | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  // 가져오기·자동 배치는 자리가 통째로 바뀐다 — 그 결과가 오면 한 번 전체 맞춤(끌어 옮기기는 맞추지 않는다)
  const fitPending = useRef(false);
  const [fitTick, setFitTick] = useState(0);
  const importFile = (file: File) => { flushRef.current?.(); fitPending.current = true; onImportFile?.(file); };
  const finishDrag = (save: boolean) => {
    const active = drag.current;
    if (!active) return;
    drag.current = null; // releasePointerCapture가 lost 이벤트를 보내도 한 번만 끝낸다.
    setPreview(null);
    const node = active.node;
    if (save && node?.moved && !readOnly) {
      fitPending.current = false;
      const positions = savedLayout ? {} : Object.fromEntries(positioned.map((item) => [item.id, { x: item.x, y: item.y }]));
      Object.defineProperty(positions, node.id, { enumerable: true, value: { x: node.x + node.dx, y: node.y + node.dy } });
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
  useLayoutEffect(() => {
    if (!fitPending.current) return;
    fitPending.current = false;
    setFitTick((tick) => tick + 1);
  }, [savedLayoutKey]);
  useLayoutEffect(() => { setExpanded(new Set()); }, [content, collapseKey]);
  useEffect(() => () => { drag.current = null; }, []);
  const exposed = new Set(paramExposed);
  const changed = new Set(comfyChangedKeys(graph, paramValues, paramExposed));
  const [editing, setEditing] = useState<string | null>(null);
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
      if (input.link || !comfyEditableValue(input.value) || comfyMediaInput(node, input.field)) continue;
      const key = `${node.id}|${input.field}`;
      const candidate = candidateByKey.get(key) ?? paramByKey.get(key);
      paramByKey.set(key, { key, label: candidate?.label ?? input.field,
        type: candidate?.type ?? (typeof input.value === "boolean" ? "bool" : typeof input.value === "number" ? "number" : "text"),
        choices: candidate?.choices?.filter(comfyEditableValue) });
    }
    return { paramByKey, textKeys: comfyTextDriveKeys([...paramByKey.values()], content) };
  }, [graph, params, candidates, content]);
  const exit = () => { flushRef.current?.(); onExit(); };

  useLayoutEffect(() => {
    const viewport = viewportRef.current;
    if (!viewport || !nodes.length || drag.current?.node) return;
    const minX = Math.min(...nodes.map((node) => node.x)), minY = Math.min(...nodes.map((node) => node.y));
    const width = Math.max(...nodes.map((node) => node.x + node.w)) - minX;
    const height = Math.max(...nodes.map((node) => node.y + (node.collapsed ? COMFY_HEADER_HEIGHT : node.h))) - minY;
    const fit = () => {
      if (drag.current?.node) return false;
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
  }, [layoutKey, fitTick]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape" && drag.current?.node) {
        event.preventDefault(); event.stopPropagation(); finishDrag(false); return;
      }
      if ((event.ctrlKey || event.metaKey) && !event.altKey && !event.repeat && !event.isComposing
        && !isTypingTarget(event.target) && !isTypingTarget(document.activeElement) && backgroundBlockCount() <= 1) {
        const key = event.key.toLowerCase();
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
          onClick={() => { flushRef.current?.(); fitPending.current = true; onResetLayout?.(); }}>자동 배치</button>
        <span className="comfy-inside-hint">노드 제목을 끌면 옮겨지고 자리는 카드에 저장 · Ctrl+Z 되돌리기</span>
        <button className="comfy-inside-exit" onClick={exit}>↑ 밖으로</button><kbd>U</kbd>
      </nav>
      {layoutNotice && <p className="comfy-inside-notice comfy-inside-layout-notice" role="status">{layoutNotice}</p>}
      {noComfyInfo && <p className="comfy-inside-notice" role="status">
        ComfyUI 노드 정보를 받지 못해 칸 종류·목록·선 색이 빠졌습니다 · ComfyUI 를 켠 뒤 다시 들어오고, 바깥 카드 칸의 목록은 ↻ 로 다시 받으세요
      </p>}
      <div className="comfy-inside-viewport" ref={viewportRef}
        onPointerDown={(event) => {
          if (event.button !== 0 && event.button !== 1) return;
          if ((event.target as Element).closest("button, input, select, textarea, .comfy-inside-node")) return;
          flushRef.current?.();
          event.preventDefault();
          event.stopPropagation();
          event.currentTarget.setPointerCapture(event.pointerId);
          drag.current = { id: event.pointerId, x: event.clientX, y: event.clientY, target: event.currentTarget };
        }}
        onPointerMove={(event) => {
          const prev = drag.current;
          if (!prev || prev.id !== event.pointerId) return;
          const dx = event.clientX - prev.x, dy = event.clientY - prev.y;
          if (prev.node) {
            prev.node.dx = dx / camera.z; prev.node.dy = dy / camera.z;
            prev.node.moved = Math.hypot(dx, dy) > 2;
            setPreview({ nodeId: prev.node.id, x: prev.node.x + prev.node.dx, y: prev.node.y + prev.node.dy });
          } else {
            prev.x = event.clientX; prev.y = event.clientY;
            setCamera((camera) => ({ ...camera, x: camera.x + dx, y: camera.y + dy }));
          }
        }}
        onPointerUp={(event) => { if (drag.current?.id === event.pointerId) finishDrag(true); }}
        onPointerCancel={(event) => { if (drag.current?.id === event.pointerId) finishDrag(false); }}
        onLostPointerCapture={(event) => { if (drag.current?.id === event.pointerId) finishDrag(false); }}>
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
                const x2 = to.x, y2 = to.y + (to.collapsed ? COMFY_HEADER_HEIGHT / 2 : COMFY_HEADER_HEIGHT + (target.inputs.filter((input) => input.link).findIndex((input) => input.field === link.field) + 0.5) * COMFY_ROW_HEIGHT);
                return <path key={`${link.to}|${link.field}`} data-output-type={output?.type ?? "unknown"}
                  d={`M${x1},${y1} C${x1 + 60},${y1} ${x2 - 60},${y2} ${x2},${y2}`}
                  stroke={comfyTypeColor(output?.type)} />;
              })}
            </svg>
            {shown.nodes.map((node) => {
              const rect = byId.get(node.id)!;
              const outputs = outputsById.get(node.id)!;
              const nodeMeta = ownEntry(metadata, node.classType);
              const sockets = node.inputs.filter((input) => input.link), widgets = node.inputs.filter((input) => !input.link);
              return <section key={node.id} data-node-id={node.id} className={"comfy-inside-node" + (rect.collapsed ? " collapsed" : "") + (preview?.nodeId === node.id ? " dragging" : "")} aria-label={node.title}
                style={{ left: rect.x, top: rect.y, width: rect.w, height: rect.collapsed ? COMFY_HEADER_HEIGHT : rect.h }}>
                <header title={node.title} onPointerDown={(event) => {
                  if (event.button !== 0 || readOnly || (event.target as Element).closest("button")) return;
                  flushRef.current?.(); event.preventDefault(); event.stopPropagation();
                  event.currentTarget.setPointerCapture(event.pointerId);
                  drag.current = { id: event.pointerId, x: event.clientX, y: event.clientY, target: event.currentTarget,
                    node: { id: node.id, x: rect.x, y: rect.y, dx: 0, dy: 0, moved: false } };
                }}>
                  {ownEntry(savedLayout?.nodes ?? {}, node.id)?.collapsed && <button className="comfy-inside-collapse"
                    aria-label={`${node.title} ${rect.collapsed ? "임시 펼치기" : "접기"}`} onClick={() => {
                      flushRef.current?.();
                      setExpanded((previous) => { const next = new Set(previous); if (next.has(node.id)) next.delete(node.id); else next.add(node.id); return next; });
                    }}>{rect.collapsed ? "▸" : "▾"}</button>}<b>{node.title}</b>{(node.title !== node.classType || nodeMeta?.api_node === true)
                  && <small>{node.title !== node.classType ? node.classType + (nodeMeta?.api_node === true ? " · API" : "") : "API"}</small>}</header>
                {!rect.collapsed && <div className="comfy-inside-body">
                {Array.from({ length: Math.max(sockets.length, outputs.length) }, (_, index) => {
                  const input = sockets[index], output = outputs[index];
                  return <div className="comfy-inside-row" key={index}>
                    <div className="comfy-inside-input" data-param-key={input ? `${node.id}|${input.field}` : undefined}>{input && <><i className="comfy-inside-socket"
                      style={{ background: comfyTypeColor(nodeMeta?.input_types[input.field]) }} /><span>{input.field}</span></>}</div>
                    {output && <div className="comfy-inside-output" title={output.type ?? "종류 정보 없음"}>
                      <span>{output.name || `출력 ${output.index + 1}`}</span><i className="comfy-inside-socket" style={{ background: comfyTypeColor(output.type) }} />
                    </div>}
                  </div>;
                })}
                {widgets.map((input) => {
                  const key = input ? `${node.id}|${input.field}` : "";
                  const scalar = !!input && !input.link && comfyEditableValue(input.value);
                  const media = !!input && comfyMediaInput(node, input.field);
                  const driven = ownEntry(drivenValues, key);
                  const value = input && (driven ?? ownEntry(paramValues ?? {}, key) ?? input.value);
                  const candidate = paramByKey.get(key);
                  const toggle = () => {
                    flushRef.current?.();
                    const next = exposed.has(key) ? (paramExposed ?? []).filter((item) => item !== key) : [...(paramExposed ?? []), key];
                    onExpose(next, next.flatMap((item) => { const param = paramByKey.get(item); return param ? [param] : []; }));
                  };
                  const multiline = comfyMultiline(input.field, input.value, nodeMeta?.input_types[input.field]);
                  return <div key={key} className={"comfy-inside-widget" + (multiline ? " multiline" : "")}>
                    <div data-param-key={key} className={"comfy-inside-input" + (exposed.has(key) ? " exposed" : changed.has(key) ? " changed" : "")}>
                      {input && <><button className="comfy-inside-dot" aria-label={`${input.field} 밖으로 내보내기`} aria-pressed={exposed.has(key)}
                          disabled={readOnly || !scalar || media || (!candidates && !exposed.has(key))} onClick={toggle}
                          title={media ? "미디어 입력점은 다음 묶음에서 지원합니다" : !scalar ? "이 값은 편집·노출할 수 없습니다" : readOnly ? "보기 모드"
                            : !candidates && !exposed.has(key) ? "칸 정보를 불러오는 중" : "바깥 카드에 표시"} />
                        <span title={`${input.field}${input.link ? "" : `: ${comfyValueLabel(value)}`}`}>
                          <label>{input.field}</label>{!input.link && (editing === key && !readOnly && driven === undefined && scalar && !media
                            ? <ComfyValueEditor key={`${key}|${content}`} value={value as Value} choices={candidate?.choices}
                              integer={nodeMeta?.input_types[input.field] === "INT"} multiline={multiline || textKeys.has(key)}
                              flushRef={editorFlushRef} onSave={(next) => onEdit(key, next)} onClose={() => setEditing(null)} />
                            : <button className={"comfy-inside-value" + (multiline ? " comfy-inside-multiline" : "")} disabled={readOnly || !scalar || media || driven !== undefined}
                              onClick={() => setEditing(key)} title={driven !== undefined ? "연결된 텍스트 — 연결을 끊으면 수동값을 다시 씁니다" : undefined}>
                              {driven !== undefined ? "연결된 텍스트 · " : ""}{comfyValueLabel(value)}</button>)}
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
