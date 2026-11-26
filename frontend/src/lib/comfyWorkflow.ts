import { arrangeNodes, type LayoutNode } from "./sceneLayout";
import { ownEntry } from "./ownEntry";

export interface ComfyNodeMetadata {
  input_types: Record<string, string | null>;
  outputs: { index: number; name: string | null; type: string | null }[];
  api_node: boolean | null;
}
export type ComfyMetadata = Record<string, ComfyNodeMetadata>;
export interface ComfyWorkflowInput { field: string; value: unknown; link?: { from: string; output: number } }
export interface ComfyWorkflowNode { id: string; classType: string; title: string; inputs: ComfyWorkflowInput[] }
export interface ComfyWorkflowGraph {
  drawable: boolean;
  nodes: ComfyWorkflowNode[];
  links: { from: string; output: number; to: string; field: string }[];
}

export function comfyEditableValue(value: unknown): value is string | number | boolean {
  return typeof value === "string" || typeof value === "boolean"
    || (typeof value === "number" && Number.isFinite(value) && !inexact(value));
}

export function comfyMediaInput(node: ComfyWorkflowNode, field: string): boolean {
  return (["LoadImage", "LoadImageMask"].includes(node.classType) && field === "image")
    || (["VHS_LoadVideoPath", "VHS_LoadVideo", "LoadVideo"].includes(node.classType)
      // 백엔드 detect_slots 와 같은 규칙 — 글자 값인 첫 칸이 영상 슬롯
      && field === ["video", "file", "path"].find((key) => node.inputs.some((input) => input.field === key && typeof input.value === "string")));
}

export function comfyFileValues(graph: ComfyWorkflowGraph): Record<string, string | number | boolean> {
  return Object.fromEntries(graph.nodes.flatMap((node) => node.inputs.flatMap((input) =>
    !input.link && comfyEditableValue(input.value) ? [[`${node.id}|${input.field}`, input.value]] : [])));
}

/** ComfyUI 화면과 같은 칸 순서(Jay 11-26) — 연결 칸 먼저, 그다음 값 칸. 각 무리 안은 노드 정의(/object_info) 순서, 정의에 없는 칸은 파일 순서.
 *  API JSON 은 KSampler 처럼 값 칸을 앞에 적기도 해서 파일 순서 그대로면 ComfyUI 와 위아래가 다르다. */
export function comfyDisplayOrder(graph: ComfyWorkflowGraph, metadata: ComfyMetadata): ComfyWorkflowGraph {
  return { ...graph, nodes: graph.nodes.map((node) => {
    const defined = Object.keys(ownEntry(metadata, node.classType)?.input_types ?? {});
    const rank = (field: string) => { const at = defined.indexOf(field); return at < 0 ? defined.length : at; };
    const inputs = node.inputs.map((input, index) => ({ input, index }))
      .sort((a, b) => Number(!a.input.link) - Number(!b.input.link) || rank(a.input.field) - rank(b.input.field) || a.index - b.index)
      .map(({ input }) => input);
    return { ...node, inputs };
  }) };
}

export function comfyChangedKeys(graph: ComfyWorkflowGraph, values: Record<string, string | number | boolean> = {}, exposed: string[] = []) {
  const visible = new Set(exposed);
  return graph.nodes.flatMap((node) => node.inputs.flatMap((input) => {
    const key = `${node.id}|${input.field}`;
    return !input.link && !comfyMediaInput(node, input.field) && comfyEditableValue(input.value)
      && !visible.has(key) && ownEntry(values, key) !== undefined && ownEntry(values, key) !== input.value ? [key] : [];
  }));
}

const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const inexact = (value: unknown) => typeof value === "number" && Number.isInteger(value) && !Number.isSafeInteger(value);
export const COMFY_LARGE_INTEGER = "큰 정수 — 워크플로 값 그대로";
const unrepresentable = (value: unknown) => inexact(value) ? COMFY_LARGE_INTEGER
  : typeof value === "number" && !Number.isFinite(value) ? "표시할 수 없는 숫자 — 워크플로 값 그대로" : value;

export function comfyValueLabel(value: unknown): string {
  if (unrepresentable(value) !== value) return unrepresentable(value) as string;
  if (typeof value === "string") return value;
  if (value === undefined) return "값 없음";
  return JSON.stringify(value, (_key, item: unknown) => unrepresentable(item));
}

export function parseComfyWorkflow(content: string): ComfyWorkflowGraph {
  const unavailable: ComfyWorkflowGraph = { drawable: false, nodes: [], links: [] };
  let raw: unknown;
  try { raw = JSON.parse(content); } catch { return unavailable; }
  if (!record(raw) || !Object.keys(raw).length || Array.isArray(raw.nodes)) return unavailable;
  const entries = Object.entries(raw);
  if (entries.some(([, node]) => !record(node) || typeof node.class_type !== "string" || !node.class_type)) return unavailable;
  const ids = new Set(entries.map(([id]) => id));
  const links: ComfyWorkflowGraph["links"] = [];
  const nodes = entries.map(([id, value]) => {
    const node = value as Record<string, unknown>;
    const classType = node.class_type as string;
    const title = record(node._meta) && typeof node._meta.title === "string" && node._meta.title ? node._meta.title : classType;
    const inputs = Object.entries(record(node.inputs) ? node.inputs : {}).map(([field, value]): ComfyWorkflowInput => {
      if (Array.isArray(value) && value.length === 2
        && (typeof value[0] === "string" || (typeof value[0] === "number" && Number.isSafeInteger(value[0])))
        && ids.has(String(value[0])) && Number.isSafeInteger(value[1]) && value[1] >= 0) {
        const link = { from: String(value[0]), output: value[1] as number };
        links.push({ ...link, to: id, field });
        return { field, value, link };
      }
      return { field, value };
    });
    return { id, classType, title, inputs };
  });
  return { drawable: true, nodes, links };
}

export function comfyOutputs(node: ComfyWorkflowNode, graph: ComfyWorkflowGraph, metadata: ComfyMetadata) {
  const outputs = new Map((ownEntry(metadata, node.classType)?.outputs ?? []).map((output) => [output.index, output]));
  for (const link of graph.links) {
    if (link.from === node.id && !outputs.has(link.output)) outputs.set(link.output, { index: link.output, name: null, type: null });
  }
  return [...outputs.values()].sort((a, b) => a.index - b.index);
}

export const COMFY_NODE_WIDTH = 300;
export const COMFY_ROW_HEIGHT = 28;
export const COMFY_HEADER_HEIGHT = 48;

export function comfyLayoutShape(graph: ComfyWorkflowGraph, metadata: ComfyMetadata) {
  let y = 0;
  const nodes: LayoutNode[] = graph.nodes.map((node) => {
    const rows = Math.max(node.inputs.length, comfyOutputs(node, graph, metadata).length, 1);
    const h = COMFY_HEADER_HEIGHT + rows * COMFY_ROW_HEIGHT + 12;
    const shape = { id: node.id, x: 0, y, w: COMFY_NODE_WIDTH, h };
    y += h + 28; // arrangeNodes는 처음부터 겹친 노드를 같은 행으로 묶으므로 분리해 시작한다.
    return shape;
  });
  return { nodes, links: graph.links.map(({ from, to }) => ({ from, to })) };
}

export function layoutComfyWorkflow(shape: ReturnType<typeof comfyLayoutShape>) {
  const positions = arrangeNodes(shape.nodes, shape.links);
  return shape.nodes.map((node) => ({ ...node, ...positions[node.id] }));
}

// ComfyUI 기본 어두운 테마의 소켓·선 색(comfyui_frontend_package 1.53.6 'Dark (Default)' node_slot) — 시안 '선 색 = ComfyUI 와 같은 종류 색'
const COMFY_SLOT_COLORS: Record<string, string> = {
  CLIP: "#FFD500", CLIP_VISION: "#A8DADC", CLIP_VISION_OUTPUT: "#ad7452", CONDITIONING: "#FFA931",
  CONTROL_NET: "#6EE7B7", IMAGE: "#64B5F6", LATENT: "#FF9CF9", MASK: "#81C784", MODEL: "#B39DDB",
  STYLE_MODEL: "#C2FFAE", VAE: "#FF6E6E", NOISE: "#B0B0B0", GUIDER: "#66FFFF", SAMPLER: "#ECB4B4",
  SIGMAS: "#CDFFCD", TAESD: "#DCC274",
};

export function comfyTypeColor(type: string | null | undefined): string {
  return (type && ownEntry(COMFY_SLOT_COLORS, type)) || "var(--muted)"; // 표에 없는 종류·메타 없음 = 회색
}
