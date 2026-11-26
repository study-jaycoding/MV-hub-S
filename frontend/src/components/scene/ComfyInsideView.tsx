import { useEffect, useMemo, useRef, useState } from "react";
import { backgroundBlockCount, isTypingTarget, useKeyOwner, useModalFocus } from "../../lib/keyGate";
import { ownEntry } from "../../lib/ownEntry";
import {
  COMFY_HEADER_HEIGHT, COMFY_ROW_HEIGHT, comfyLayoutShape, comfyOutputs, comfyTypeColor,
  comfyValueLabel, layoutComfyWorkflow, parseComfyWorkflow, type ComfyMetadata,
} from "../../lib/comfyWorkflow";

export function ComfyInsideView({ sceneName, workflowName, content, metadata, paramExposed, paramValues, onExit }: {
  sceneName: string;
  workflowName: string;
  content: string;
  metadata: ComfyMetadata;
  paramExposed?: string[];
  paramValues?: Record<string, string | number | boolean>;
  onExit: () => void;
}) {
  const rootRef = useRef<HTMLDivElement>(null);
  const viewportRef = useRef<HTMLDivElement>(null);
  useKeyOwner();
  useModalFocus(rootRef);
  const graph = useMemo(() => parseComfyWorkflow(content), [content]);
  const shape = comfyLayoutShape(graph, metadata);
  const layoutKey = JSON.stringify(shape);
  const layoutCache = useRef<{ key: string; nodes: ReturnType<typeof layoutComfyWorkflow> } | null>(null);
  if (layoutCache.current?.key !== layoutKey) layoutCache.current = { key: layoutKey, nodes: layoutComfyWorkflow(shape) };
  const nodes = layoutCache.current.nodes;
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const [camera, setCamera] = useState({ x: 36, y: 36, z: 1 });
  const drag = useRef<{ id: number; x: number; y: number } | null>(null);
  const exposed = new Set(paramExposed);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key.toLowerCase() !== "u" || event.ctrlKey || event.metaKey || event.altKey || event.repeat
        || event.isComposing || event.keyCode === 229 || isTypingTarget(event.target)
        || isTypingTarget(document.activeElement) || backgroundBlockCount() > 1) return;
      event.preventDefault();
      event.stopPropagation();
      onExit();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onExit]);

  useEffect(() => {
    const viewport = viewportRef.current;
    if (!viewport) return;
    const onWheel = (event: WheelEvent) => {
      event.preventDefault();
      event.stopPropagation();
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
      onDragOver={(event) => { event.preventDefault(); event.stopPropagation(); }} onDrop={(event) => { event.preventDefault(); event.stopPropagation(); }}>
      <nav className="comfy-inside-path" aria-label="워크플로 경로">
        <button onClick={onExit}>캔버스 · {sceneName}</button>
        <span>› Comfy · {workflowName || "workflow"}</span>
        <button className="comfy-inside-exit" onClick={onExit}>↑ 밖으로</button><kbd>U</kbd>
      </nav>
      <div className="comfy-inside-viewport" ref={viewportRef}
        onPointerDown={(event) => {
          if (event.button !== 0 && event.button !== 1) return;
          event.preventDefault();
          event.stopPropagation();
          event.currentTarget.setPointerCapture(event.pointerId);
          drag.current = { id: event.pointerId, x: event.clientX, y: event.clientY };
        }}
        onPointerMove={(event) => {
          const prev = drag.current;
          if (!prev || prev.id !== event.pointerId) return;
          const dx = event.clientX - prev.x, dy = event.clientY - prev.y;
          drag.current = { id: event.pointerId, x: event.clientX, y: event.clientY };
          setCamera((camera) => ({ ...camera, x: camera.x + dx, y: camera.y + dy }));
        }}
        onPointerUp={(event) => {
          if (drag.current?.id !== event.pointerId) return;
          drag.current = null;
          event.currentTarget.releasePointerCapture(event.pointerId);
        }}
        onLostPointerCapture={() => { drag.current = null; }}>
        {!graph.drawable ? <p className="comfy-inside-unavailable">이 워크플로는 그릴 수 없습니다 · API 형식 JSON을 확인하세요</p> : (
          <div className="comfy-inside-graph" style={{ transform: `translate(${camera.x}px, ${camera.y}px) scale(${camera.z})` }}>
            <svg className="comfy-inside-wires" aria-label="노드 연결">
              {graph.links.map((link) => {
                const from = byId.get(link.from)!, to = byId.get(link.to)!;
                const source = graph.nodes.find((node) => node.id === link.from)!;
                const target = graph.nodes.find((node) => node.id === link.to)!;
                const outputs = comfyOutputs(source, graph, metadata);
                const outputRow = outputs.findIndex((output) => output.index === link.output);
                const output = outputs[outputRow];
                const x1 = from.x + from.w, y1 = from.y + COMFY_HEADER_HEIGHT + (outputRow + 0.5) * COMFY_ROW_HEIGHT;
                const x2 = to.x, y2 = to.y + COMFY_HEADER_HEIGHT + (target.inputs.findIndex((input) => input.field === link.field) + 0.5) * COMFY_ROW_HEIGHT;
                return <path key={`${link.to}|${link.field}`} data-output-type={output?.type ?? "unknown"}
                  d={`M${x1},${y1} C${x1 + 60},${y1} ${x2 - 60},${y2} ${x2},${y2}`}
                  stroke={comfyTypeColor(output?.type)} />;
              })}
            </svg>
            {graph.nodes.map((node) => {
              const rect = byId.get(node.id)!;
              const outputs = comfyOutputs(node, graph, metadata);
              const nodeMeta = ownEntry(metadata, node.classType);
              return <section key={node.id} className="comfy-inside-node" aria-label={node.title}
                style={{ left: rect.x, top: rect.y, width: rect.w, height: rect.h }}>
                <header title={node.title}><b>{node.title}</b><small>{node.classType}{nodeMeta?.api_node === true ? " · API" : ""}</small></header>
                {Array.from({ length: Math.max(node.inputs.length, outputs.length, 1) }, (_, index) => {
                  const input = node.inputs[index], output = outputs[index];
                  const key = input ? `${node.id}|${input.field}` : "";
                  const color = comfyTypeColor(input ? nodeMeta?.input_types[input.field] : null);
                  return <div className="comfy-inside-row" key={index}>
                    <div className={"comfy-inside-input" + (exposed.has(key) ? " exposed" : "")}>
                      {input && <><i className="comfy-inside-socket" style={{ background: color }} />
                        <span title={`${input.field}${input.link ? "" : `: ${comfyValueLabel(paramValues?.[key] ?? input.value)}`}`}>
                          {input.field}{!input.link && <span className="comfy-inside-value">: {comfyValueLabel(paramValues?.[key] ?? input.value)}</span>}
                        </span></>}
                    </div>
                    {output && <div className="comfy-inside-output" title={output.type ?? "종류 정보 없음"}>
                      <span>{output.name || `출력 ${output.index + 1}`}</span>
                      <i className="comfy-inside-socket" style={{ background: comfyTypeColor(output.type) }} />
                    </div>}
                  </div>;
                })}
              </section>;
            })}
          </div>
        )}
      </div>
    </div>
  );
}
