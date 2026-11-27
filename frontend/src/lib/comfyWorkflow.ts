import { arrangeNodes, type LayoutNode } from "./sceneLayout";
import { ownEntry } from "./ownEntry";
import { sha256Js } from "./editShare";
import type { Scene, SceneComfyCfg } from "./scenes";

export const isComfyInputKey = (value: unknown): value is string => typeof value === "string" && /^[^|]+\|[^|]+$/.test(value);
export const isComfySourceIndex = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
export type ComfyInputRole = "multimodal" | "prompt";
export function cleanComfyInputRoles(value: unknown): Record<string, ComfyInputRole> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return Object.fromEntries(Object.entries(value).filter(([key, role]) => isComfyInputKey(key) && (role === "multimodal" || role === "prompt")));
}
// 모르는 표식을 버리면 옛 순서 주입으로 실행된다. 손상도 지원하지 않는 버전으로 남겨 실행을 막는다.
export const cleanComfyBindingVersion = (value: unknown): number => typeof value === "number" && Number.isSafeInteger(value) ? value : -1;

/** IDB·허브 수신은 실행 표식을 보존한다. 새 입력 계약의 자료형만 검사하고 정상 씬은 그대로 돌려준다. */
export function cleanSceneComfyBindings(scene: Scene): Scene {
  // 목록이 아닌 깨진 씬은 손대지 않고 그대로 — 여기서 비우면 다음 저장 때 원문이 빈 씬으로 덮일 수 있다(리뷰 5, 2A-1 전과 같은 처리).
  if (!scene || typeof scene !== "object" || !Array.isArray(scene.cards) || !Array.isArray(scene.edges)) return scene;
  let changed = false;
  const cards = scene.cards.map(card => {
    if (!card.comfyCfg) return card;
    if ((card.comfyCfg.inputBindingVersion === undefined || card.comfyCfg.inputBindingVersion === 1) && card.comfyCfg.inputRoles === undefined) return card;
    const cfg = { ...card.comfyCfg };
    let cfgChanged = false;
    if (cfg.inputBindingVersion !== undefined) cfg.inputBindingVersion = cleanComfyBindingVersion(cfg.inputBindingVersion);
    if (cfg.inputRoles !== undefined) {
      cfg.inputRoles = cleanComfyInputRoles(cfg.inputRoles);
      cfgChanged = JSON.stringify(cfg.inputRoles) !== JSON.stringify(card.comfyCfg.inputRoles);
    }
    if (cfg.inputRoles !== undefined && cfg.inputBindingVersion === undefined) cfg.inputBindingVersion = -1;
    if (cfg.inputBindingVersion === 2 && Array.isArray(cfg.paramExposed)) {
      cfg.paramExposed = cfg.paramExposed.filter(key => !cfg.inputRoles?.[key]);
      cfgChanged ||= cfg.paramExposed.length !== card.comfyCfg.paramExposed?.length;
    }
    if (!cfgChanged && cfg.inputBindingVersion === card.comfyCfg.inputBindingVersion) return card;
    changed = true; return { ...card, comfyCfg: cfg };
  });
  const edges = scene.edges.map(edge => {
    if ((edge.comfyInput === undefined || isComfyInputKey(edge.comfyInput))
      && (edge.comfySourceIndex === undefined || isComfySourceIndex(edge.comfySourceIndex))) return edge;
    const next = { ...edge };
    if (next.comfyInput !== undefined && !isComfyInputKey(next.comfyInput)) next.comfyInput = "!invalid";
    if (next.comfySourceIndex !== undefined && !isComfySourceIndex(next.comfySourceIndex)) next.comfySourceIndex = -1;
    if (next.comfyInput === edge.comfyInput && next.comfySourceIndex === edge.comfySourceIndex) return edge;
    changed = true; return next;
  });
  return changed ? { ...scene, cards, edges } : scene;
}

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
    || (node.classType === "LoadAudio" && field === "audio")
    || (["VHS_LoadVideoPath", "VHS_LoadVideo", "LoadVideo"].includes(node.classType)
      // 백엔드 detect_slots 와 같은 규칙 — 글자 값인 첫 칸이 영상 슬롯
      && field === ["video", "file", "path"].find((key) => node.inputs.some((input) => input.field === key && typeof input.value === "string")));
}

/** 워크플로의 그림·영상 입력 칸 수 — 노드 하나가 칸 하나(백엔드 detect_slots 와 같다). 연결한 미디어가 이보다 많으면 서버가 실행을 거절한다(comfy.py). */
export function comfyMediaSlotCounts(graph: ComfyWorkflowGraph): { image: number; video: number; audio: number } {
  let image = 0;
  let video = 0;
  let audio = 0;
  for (const node of graph.nodes) {
    if (!node.inputs.some((input) => comfyMediaInput(node, input.field))) continue;
    if (node.classType === "LoadImage" || node.classType === "LoadImageMask") image += 1;
    else if (node.classType === "LoadAudio") audio += 1;
    else video += 1;
  }
  return { image, video, audio };
}

export function comfyFileValues(graph: ComfyWorkflowGraph): Record<string, string | number | boolean> {
  return Object.fromEntries(graph.nodes.flatMap((node) => node.inputs.flatMap((input) =>
    !input.link && comfyEditableValue(input.value) ? [[`${node.id}|${input.field}`, input.value]] : [])));
}

/** v2에서 역할을 고를 때 확인한 STRING 메타를 params에 함께 보관한다. Option 표시와는 별개다. */
export function comfyPromptKeys(cfg: SceneComfyCfg | undefined): ReadonlySet<string> {
  const graph = parseComfyWorkflow(cfg?.content || "");
  return new Set(Object.entries(cleanComfyInputRoles(cfg?.inputRoles)).flatMap(([key, role]) => {
    const [id, field] = key.split("|");
    const node = graph.nodes.find(item => item.id === id);
    const input = node?.inputs.find(item => item.field === field);
    const param = cfg?.params?.find(item => item.key === key);
    return role === "prompt" && input && !input.link && typeof input.value === "string" && node && !comfyMediaInput(node, field)
      && param?.type === "text" && param.inputType === "STRING" && !param.choices?.length ? [key] : [];
  }));
}

/** ComfyUI 화면과 같은 칸 순서(Jay 11-26·11-27) — 선 전용 칸(MODEL·IMAGE 등) 먼저, 값 칸(INT·STRING·COMBO 등)은 선이 꽂혀도 그 뒤.
 *  허브는 선 꽂힌 칸을 위 줄에 그리므로 무리는 선 꽂힘 → 칸 종류 순. 각 무리 안은 노드 정의(/object_info) 순서, 정의에 없는 칸은 파일 순서.
 *  늘어나는 칸(ref_images.ref_image_0)은 묶음 이름(ref_images)의 자리·종류를 따른다. API JSON 은 값 칸을 앞에 적기도 해서 파일 순서 그대로면 위아래가 다르다. */
const COMFY_WIDGET_TYPE = /^(INT|FLOAT|STRING|BOOLEAN|COMBO)$|DYNAMICCOMBO/;
export const comfyOptionType = (type: string | null | undefined) => !type || COMFY_WIDGET_TYPE.test(type);
export function comfyDisplayOrder(graph: ComfyWorkflowGraph, metadata: ComfyMetadata): ComfyWorkflowGraph {
  return { ...graph, nodes: graph.nodes.map((node) => {
    const types = ownEntry(metadata, node.classType)?.input_types ?? {};
    const defined = Object.keys(types);
    const own = (field: string) => defined.includes(field) ? field : field.split(".")[0];
    const rank = (field: string) => { const at = defined.indexOf(own(field)); return at < 0 ? defined.length : at; };
    const widget = (field: string) => Number(COMFY_WIDGET_TYPE.test(ownEntry(types, own(field)) ?? ""));
    const inputs = node.inputs.map((input, index) => ({ input, index }))
      .sort((a, b) => Number(!a.input.link) - Number(!b.input.link) || (a.input.link ? widget(a.input.field) - widget(b.input.field) : 0)
        || rank(a.input.field) - rank(b.input.field) || a.index - b.index)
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

export interface ComfyInsideLayout {
  v: 1;
  contentKey: string;
  source: "manual" | "comfyui";
  nodes: Record<string, { x: number; y: number; w?: number; h?: number; collapsed?: true }>;
  groups?: { title: string; x: number; y: number; w: number; h: number; color?: string }[];
}

export const comfyContentKey = (content: string) => sha256Js(new TextEncoder().encode(content));
export const COMFY_LAYOUT_NODE_LIMIT = 2000;
export const COMFY_LAYOUT_FILE_LIMIT = 20 * 1024 * 1024;
const coordinate = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && Math.abs(value) <= 1e6;
const dimension = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value >= 20 && value <= 20000;
const plain = (value: unknown): value is Record<string, unknown> => record(value)
  && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);

/** 씬 파일·IDB·허브 수신과 사용 지점 모두 같은 검사. 하나라도 손상되면 전체를 버린다. */
export function cleanComfyInsideLayout(raw: unknown): ComfyInsideLayout | undefined {
  if (!plain(raw) || raw.v !== 1 || typeof raw.contentKey !== "string" || raw.contentKey.length > 64
    || (raw.source !== "manual" && raw.source !== "comfyui") || !plain(raw.nodes)
    || Object.keys(raw.nodes).length > COMFY_LAYOUT_NODE_LIMIT) return;
  const entries: [string, ComfyInsideLayout["nodes"][string]][] = [];
  for (const [id, item] of Object.entries(raw.nodes)) {
    if (id.length > 64 || !plain(item) || !coordinate(item.x) || !coordinate(item.y)
      || (item.w !== undefined && !dimension(item.w)) || (item.h !== undefined && !dimension(item.h))
      || (item.collapsed !== undefined && item.collapsed !== true)) return;
    entries.push([id, { x: item.x, y: item.y, ...(item.w !== undefined ? { w: item.w as number } : {}),
      ...(item.h !== undefined ? { h: item.h as number } : {}), ...(item.collapsed === true ? { collapsed: true } : {}) }]);
  }
  let groups: ComfyInsideLayout["groups"];
  if (raw.groups !== undefined) {
    if (!Array.isArray(raw.groups) || raw.groups.length > 500) return;
    groups = [];
    for (const item of raw.groups) {
      if (!plain(item) || typeof item.title !== "string" || item.title.length > 200 || !coordinate(item.x) || !coordinate(item.y)
        || !dimension(item.w) || !dimension(item.h) || (item.color !== undefined && (typeof item.color !== "string" || item.color.length > 32))) return;
      groups.push({ title: item.title, x: item.x, y: item.y, w: item.w, h: item.h,
        ...(item.color !== undefined ? { color: item.color as string } : {}) });
    }
  }
  return { v: 1, contentKey: raw.contentKey, source: raw.source, nodes: Object.fromEntries(entries.sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)), ...(groups?.length ? { groups } : {}) };
}

export const COMFY_NODE_WIDTH = 300;
export const COMFY_ROW_HEIGHT = 20;
export const COMFY_HEADER_HEIGHT = 30;
export const COMFY_VALUE_HEIGHT = 22;
export const comfyMultiline = (field: string, value: unknown, type?: string | null) => typeof value === "string"
  && (value.includes("\n") || value.length > 80 || (type !== "COMBO" && /text|prompt|positive|negative|string/i.test(field)));

export function comfyLayoutShape(graph: ComfyWorkflowGraph, metadata: ComfyMetadata) {
  let y = 0;
  const nodes: LayoutNode[] = graph.nodes.map((node) => {
    const sockets = Math.max(node.inputs.filter((input) => input.link).length, comfyOutputs(node, graph, metadata).length);
    const widgets = node.inputs.filter((input) => !input.link).reduce((height, input) => height
      + (comfyMultiline(input.field, input.value, ownEntry(metadata, node.classType)?.input_types[input.field]) ? 106 : COMFY_VALUE_HEIGHT + 6), 0);
    const h = COMFY_HEADER_HEIGHT + sockets * COMFY_ROW_HEIGHT + widgets + 10;
    const shape = { id: node.id, x: 0, y, w: COMFY_NODE_WIDTH, h };
    y += h + 28;
    return shape;
  });
  return { nodes, links: graph.links.map(({ from, to }) => ({ from, to })) };
}

export function layoutComfyWorkflow(shape: ReturnType<typeof comfyLayoutShape>) {
  const positions = arrangeNodes(shape.nodes, shape.links);
  return shape.nodes.map((node) => ({ ...node, ...positions[node.id] }));
}

export function comfySavedLayout(raw: unknown, contentKey: string) {
  const layout = cleanComfyInsideLayout(raw);
  return layout?.contentKey === contentKey ? layout : undefined;
}

export function comfyPositionedNodes(automatic: LayoutNode[], layout?: ComfyInsideLayout) {
  return automatic.map((node) => {
    const saved = layout && ownEntry(layout.nodes, node.id);
    return saved ? { ...node, x: saved.x, y: saved.y, w: Math.max(node.w, saved.w ?? 0), h: Math.max(node.h, saved.h ?? 0),
      ...(saved.collapsed ? { collapsed: true as const } : {}) } : node;
  });
}

/** 일반 저장 파일을 실행용으로 변환하지 않고 최상위 id+종류의 자리만 읽는다. */
export function importComfyUILayout(raw: unknown, content: string, metadata: ComfyMetadata = {}): { layout?: ComfyInsideLayout; message: string } {
  const graph = parseComfyWorkflow(content);
  if (!graph.drawable) return { message: "API 파일을 먼저 넣으세요 — 일반 저장 파일은 노드 자리만 가져옵니다" };
  if (graph.nodes.length > COMFY_LAYOUT_NODE_LIMIT) return { message: "노드 2000개를 넘는 배치는 저장할 수 없습니다" };
  if (!record(raw) || !Array.isArray(raw.nodes)) return { message: "ComfyUI 일반 저장 파일을 골라 주세요" };
  const ui = new Map<string, Record<string, unknown>>();
  const apiById = new Map(graph.nodes.map((node) => [node.id, node]));
  let notes = 0, disabled = 0, virtual = 0;
  for (const node of raw.nodes) {
    if (!record(node) || !((typeof node.id === "string" && node.id.length <= 64) || (typeof node.id === "number" && Number.isSafeInteger(node.id)))
      || typeof node.type !== "string") return { message: "노드 번호·종류를 읽을 수 없습니다" };
    const id = String(node.id);
    if (ui.has(id)) return { message: "노드 번호가 겹치는 저장 파일은 가져올 수 없습니다" };
    ui.set(id, node);
    if (["Note", "MarkdownNote"].includes(node.type)) notes++;
    else if (node.mode === 2 || node.mode === 4) disabled++;
    else if (node.type === "Reroute" || apiById.get(id)?.classType !== node.type) virtual++;
  }
  const supported = graph.nodes.filter((node) => !node.id.includes(":"));
  if (!supported.length) return { message: `서브그래프라 v1 미지원 ${graph.nodes.length}개 — 가져올 수 있는 최상위 API 노드가 없습니다` };
  const entries: [string, ComfyInsideLayout["nodes"][string]][] = [];
  for (const node of supported) {
    const match = ui.get(node.id);
    if (!match || match.type !== node.classType || match.mode === 2 || match.mode === 4 || ["Note", "MarkdownNote", "Reroute"].includes(match.type as string)) continue;
    const pos = match.pos, size = match.size;
    if (!Array.isArray(pos) || !Array.isArray(size) || !coordinate(pos[0]) || !coordinate(pos[1]) || !dimension(size[0]) || !dimension(size[1]))
      return { message: "노드 자리·크기가 올바르지 않습니다" };
    entries.push([node.id, { x: pos[0], y: pos[1] - COMFY_HEADER_HEIGHT, w: size[0], h: size[1] + COMFY_HEADER_HEIGHT,
      ...(record(match.flags) && match.flags.collapsed === true ? { collapsed: true as const } : {}) }]);
  }
  const matched = entries.length;
  if (matched / supported.length < .5) return { message: `이 워크플로의 저장 파일이 아닌 것 같습니다(맞는 노드 ${matched}/${supported.length})` };
  const nodes = Object.fromEntries(entries);
  const shape = comfyLayoutShape(graph, metadata);
  const placed = comfyPositionedNodes(shape.nodes, { v: 1, source: "comfyui", contentKey: "", nodes }).filter((node) => ownEntry(nodes, node.id));
  const right = Math.max(...placed.map((node) => node.x + node.w)) + 60;
  let y = Math.min(...placed.map((node) => node.y));
  for (const node of shape.nodes) if (!ownEntry(nodes, node.id)) {
    entries.push([node.id, { x: right, y }]);
    y += node.h + 28;
  }
  const groups: NonNullable<ComfyInsideLayout["groups"]> = [];
  if (raw.groups !== undefined) {
    if (!Array.isArray(raw.groups)) return { message: "그룹 상자를 읽을 수 없습니다" };
    for (const group of raw.groups) {
      if (!record(group) || !Array.isArray(group.bounding)) return { message: "그룹 상자를 읽을 수 없습니다" };
      const [x, y, w, h] = group.bounding;
      groups.push({ title: group.title as string, x, y, w, h, ...(group.color !== undefined ? { color: group.color as string } : {}) });
    }
  }
  const layout = cleanComfyInsideLayout({ v: 1, contentKey: comfyContentKey(content), source: "comfyui", nodes: Object.fromEntries(entries), ...(groups.length ? { groups } : {}) });
  if (!layout) return { message: "노드·그룹 배치가 저장 범위를 벗어났습니다" };
  const subgraphs = graph.nodes.length - supported.length, unmatched = supported.length - matched;
  // 0개인 항목은 알림에 적지 않는다(Claude 화면 확인 11-26)
  const dropped = [notes && `메모 ${notes}개`, disabled && `꺼 둔 노드 ${disabled}개`, virtual && `가상 노드 ${virtual}개`].filter(Boolean);
  const message = [`노드 ${matched}개 자리를 가져왔습니다`, dropped.length ? `${dropped.join("·")}는 API 에 없어 뺐습니다` : "",
    subgraphs ? `서브그래프라 v1 미지원 ${subgraphs}개` : "", unmatched ? `짝 없는 노드 ${unmatched}개는 오른쪽에` : ""].filter(Boolean).join(" · ");
  return { layout, message };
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
