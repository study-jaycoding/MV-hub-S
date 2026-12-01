import { arrangeNodes, type LayoutNode } from "./sceneLayout";
import { ownEntry } from "./ownEntry";
import { sha256Js } from "./editShare";
import type { Scene, SceneComfyCfg } from "./scenes";
import { getAccountNamespace, getConnectionKey } from "./accountScope";
import { getAuthToken } from "./http";
import { t } from "./i18n";

export const isComfyInputKey = (value: unknown): value is string => typeof value === "string" && /^[^|]+\|[^|]+$/.test(value);
export const isComfySourceIndex = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
export type ComfyInputRole = "multimodal" | "prompt";
export interface ComfyInputNode { id: string; kind: "ref" | "text"; x: number; y: number; label?: string }
export type ComfyInputGroupPlan = Record<string, { fields: string[]; required: string[]; end: number; definitionKey: string }>;
export const comfyNodeBindings = <T extends { inputBindingVersion?: unknown }>(cfg: T | undefined): cfg is T & { inputBindingVersion: 3 | 4 } => cfg?.inputBindingVersion === 3 || cfg?.inputBindingVersion === 4;
export const comfyInputNameHasInvalidChars = (label: string): boolean => /[\p{Cc}\u2028\u2029\u115F\u1160\u3164\uFFA0\u2800]|(?!\u200D)\p{Cf}/u.test(label);
export function comfyInputNodeNamed(node: Pick<ComfyInputNode, "label">): boolean {
  return typeof node.label === "string" && !comfyInputNameHasInvalidChars(node.label) && !!node.label.trim() && [...node.label.trim()].length <= 20;
}
export function comfyInputNodeName(node: Pick<ComfyInputNode, "kind" | "label">, index: number): string {
  return comfyInputNodeNamed(node) ? node.label!.trim() : `${node.kind === "ref" ? "Ref" : "Text"} ${index + 1}`;
}
export const comfyRoleBindings = (cfg: SceneComfyCfg | undefined): cfg is SceneComfyCfg & { inputBindingVersion: 2 | 3 | 4 } => cfg?.inputBindingVersion === 2 || comfyNodeBindings(cfg);
export const comfyInputNodeKey = (node: Pick<ComfyInputNode, "id" | "kind">) => `$${node.kind}|${node.id}`;
export const comfyPhysicalInputKeys = (cfg: SceneComfyCfg, key: string): string[] => comfyNodeBindings(cfg)
  ? Object.keys(cfg.inputRoles ?? {}).filter(field => cfg.inputNodeOf?.[field] === key.split("|")[1]) : [key];
export const comfyInputNodeIdentity = (cfg: Pick<SceneComfyCfg, "inputNodes" | "inputNodeOf">) => ({
  inputNodes: Array.isArray(cfg.inputNodes) ? cfg.inputNodes.map(node => record(node) ? { id: node.id, kind: node.kind } : node) : cfg.inputNodes,
  inputNodeOf: cfg.inputNodeOf && Object.entries(cfg.inputNodeOf).sort(([a], [b]) => a.localeCompare(b)),
});

/** 원문은 보존하고 실행·편집 경계에서 손상을 거절한다. */
export function comfyInputNodesError(cfg: SceneComfyCfg): string | undefined {
  const bad = "Comfy 입력 노드 정보가 손상되었습니다 — API 파일을 다시 넣으세요";
  const planError = comfyGroupPlanShapeError(cfg);
  if (planError) return planError;
  if (!comfyNodeBindings(cfg)) return cfg.inputNodes !== undefined || cfg.inputNodeOf !== undefined ? bad : undefined;
  if (!Array.isArray(cfg.inputNodes) || !record(cfg.inputNodeOf) || !record(cfg.inputRoles)) return bad;
  const ids = new Set<string>();
  for (const node of cfg.inputNodes) {
    if (!record(node) || typeof node.id !== "string" || !/^[A-Za-z0-9_-]{1,32}$/.test(node.id) || ids.has(node.id)
      || !["ref", "text"].includes(node.kind) || !Number.isFinite(node.x) || !Number.isFinite(node.y)) return bad;
    ids.add(node.id);
  }
  if (["ref", "text"].some(kind => cfg.inputNodes!.filter(node => node.kind === kind).length > 32)) return bad;
  for (const [key, id] of Object.entries(cfg.inputNodeOf)) if (!isComfyInputKey(key) || typeof id !== "string" || !ids.has(id)) return bad;
  for (const [key, role] of Object.entries(cfg.inputRoles)) {
    if (!isComfyInputKey(key) || !["multimodal", "prompt"].includes(role)) return bad;
    const node = cfg.inputNodes.find(node => node.id === ownEntry(cfg.inputNodeOf!, key));
    if (!node || node.kind !== (role === "multimodal" ? "ref" : "text")) return bad;
  }
  return undefined;
}

/** 옛 카드는 표시만 파생한다. 명시 편집으로 전환할 때 새 id를 부여한다. */
export function comfyDisplayInputNodes(cfg: SceneComfyCfg, left = -300, metadata = comfyMetadataFor(cfg.content)): ComfyInputNode[] {
  if (comfyNodeBindings(cfg)) return Array.isArray(cfg.inputNodes) ? cfg.inputNodes.filter(node => node && ["ref", "text"].includes(node.kind) && Number.isFinite(node.x) && Number.isFinite(node.y)) : [];
  const roles = cleanComfyInputRoles(cfg.inputRoles);
  const layout = comfySavedLayout(cfg.insideLayout, comfyContentKey(cfg.content || ""));
  const prompts = [...comfyPromptKeys(cfg, metadata)];
  return [
    ...(Object.values(roles).includes("multimodal") || layout?.inputs?.ref ? [{ id: "$ref", kind: "ref" as const, x: left, y: 0, ...layout?.inputs?.ref }] : []),
    ...prompts.map((_, index) => ({ id: index ? `$text${index + 1}` : "$text", kind: "text" as const,
      x: layout?.inputs?.text?.x ?? left, y: (layout?.inputs?.text?.y ?? COMFY_INPUT_NODE.gap) + index * COMFY_INPUT_NODE.gap })),
    ...(!prompts.length && layout?.inputs?.text ? [{ id: "$text", kind: "text" as const, ...layout.inputs.text }] : []),
  ];
}
export interface ComfyPublic {
  v: 1;
  redacted: true;
  rerun_blocked: boolean;
  redacted_slots: { node_id: string; field: string; kind: "input" | "provenance" }[];
  reason?: "unparsed";
}
export const COMFY_PUBLIC_INPUT_MESSAGE = "그대로 다시 실행할 수 없는 입력 있음";

export function cleanComfyPublic(value: unknown): ComfyPublic | undefined {
  if (!record(value) || value.v !== 1 || value.redacted !== true || typeof value.rerun_blocked !== "boolean"
    || !Array.isArray(value.redacted_slots) || value.redacted_slots.some(slot => !record(slot)
      || typeof slot.node_id !== "string" || typeof slot.field !== "string" || !isComfyInputKey(`${slot.node_id}|${slot.field}`)
      || !["input", "provenance"].includes(String(slot.kind)))
    || (value.reason !== undefined && value.reason !== "unparsed")) return undefined;
  return { v: 1, redacted: true, rerun_blocked: value.rerun_blocked,
    redacted_slots: value.redacted_slots.map(slot => ({ node_id: slot.node_id, field: slot.field, kind: slot.kind })),
    ...(value.reason === "unparsed" ? { reason: "unparsed" as const } : {}) };
}

export function assertComfyPublicWorkflow(cfg: SceneComfyCfg | undefined): void {
  if (cfg?.comfyPublic?.reason === "unparsed")
    throw new Error(`${COMFY_PUBLIC_INPUT_MESSAGE} — API 워크플로 파일을 새로 넣으세요`);
}

export function isComfyApiWorkflow(content: string): boolean {
  if (!parseComfyWorkflow(content).drawable) return false;
  try {
    const raw: unknown = JSON.parse(content);
    return record(raw) && Object.values(raw).every(node => record(node) && record(node.inputs));
  } catch { return false; }
}
export function cleanComfyInputRoles(value: unknown): Record<string, ComfyInputRole> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return Object.fromEntries(Object.entries(value).filter(([key, role]) => isComfyInputKey(key) && (role === "multimodal" || role === "prompt")));
}
// 모르는 표식을 버리면 옛 순서 주입으로 실행된다. 손상도 지원하지 않는 버전으로 남겨 실행을 막는다.
export const cleanComfyBindingVersion = (value: unknown): number => typeof value === "number" && Number.isSafeInteger(value) ? value : -1;

export const comfyCutKeys = (value: unknown): string[] => Array.isArray(value) ? value.filter((key): key is string => typeof key === "string") : [];

/** 손상된 끊김을 지우면 원래 선으로 실행된다. 수신 원문을 그대로 보존한다. */
export function cleanComfyCutLinks(value: unknown, content = ""): unknown {
  const links = new Set(parseComfyWorkflow(content).links.map(link => `${link.to}|${link.field}`));
  if (!Array.isArray(value) || value.some(key => !isComfyInputKey(key) || !links.has(key))) return value;
  return [...new Set(value as string[])].sort();
}

export function comfyCutStatus(cfg: SceneComfyCfg, metadata = comfyMetadataFor(cfg.content)): { error?: string; inactive: string[]; damaged?: true } {
  if (cfg.cutLinks === undefined || (Array.isArray(cfg.cutLinks) && !cfg.cutLinks.length)) return { error: undefined, inactive: [] as string[] };
  const cuts = comfyCutKeys(cfg.cutLinks), original = parseComfyWorkflow(cfg.content || "");
  const links = new Set(original.links.map(link => `${link.to}|${link.field}`));
  if (cfg.cutLinks !== undefined && (!Array.isArray(cfg.cutLinks) || cfg.cutLinks.some(key => !isComfyInputKey(key) || !links.has(key))))
    return { error: "끊긴 선 목록이 손상되었습니다 — 이 끊김을 풀면 원래 선이 돌아옵니다", inactive: [], damaged: true };
  const active = comfyCutGraph({ ...cfg, cutLinks: undefined }, metadata);
  const activeLinks = new Set(active.links.map(link => `${link.to}|${link.field}`));
  const inactiveNodes = comfyInactiveSources(original, active), allowed = comfyCuttableKeys({ ...cfg, cutLinks: undefined }, metadata);
  const inactive = cuts.filter(key => !activeLinks.has(key) || inactiveNodes.has(key.split("|")[0]));
  const invalid = cuts.filter(key => !inactive.includes(key) && !allowed.has(key));
  const missingMetadata = invalid.filter(key => {
    const node = original.nodes.find(node => node.id === key.split("|")[0]);
    const meta = node && ownEntry(metadata ?? {}, node.classType);
    return !meta?.input_definitions || meta.incomplete;
  });
  const unsupported = invalid.filter(key => !missingMetadata.includes(key));
  return { error: [missingMetadata.length ? `ComfyUI 노드 정보 필요: ${missingMetadata.join(", ")}` : "",
    unsupported.length ? `끊긴 입력은 Ref·Text로 대신할 수 없거나 노드 정보 확인이 필요합니다: ${unsupported.join(", ")}` : ""].filter(Boolean).join(" · ") || undefined,
    inactive, ...(invalid.length > missingMetadata.length ? { damaged: true as const } : {}) };
}

/** 메타/contentKey는 원본을 사용하고, 제출할 때만 이 사본을 만든다. 앞 노드는 남긴다. */
export function comfyRunContent(cfg: SceneComfyCfg): string {
  const content = cfg.content || "";
  if (cfg.cutLinks === undefined) return content;
  const cuts = comfyCutKeys(cfg.cutLinks), links = new Set(parseComfyWorkflow(content).links.map(link => `${link.to}|${link.field}`));
  if (!Array.isArray(cfg.cutLinks) || cfg.cutLinks.some(key => !isComfyInputKey(key) || !links.has(key)))
    throw new Error("끊긴 선 목록이 손상되었습니다 — 안쪽에서 이 끊김을 풀거나 API 파일을 다시 넣으세요");
  if (!cuts.length) return content;
  return editWorkflowNumbers(content, copy => {
    for (const key of cuts) {
      const [id, field] = key.split("|");
      delete copy[id].inputs[field];
    }
  });
}

export function editWorkflowNumbers(content: string, edit: (copy: Record<string, { inputs: Record<string, unknown>; [key: string]: unknown }>, numberValue: (value: unknown) => unknown) => void, insertedValues?: unknown): string {
  // JSON의 숫자 원문을 잠시 문자열로 보관해 큰 정수·정밀한 소수가 반올림되지 않게 한다.
  const tokenPattern = /"(?:\\.|[^"\\])*"|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g;
  const tokens = [...content.match(tokenPattern) ?? [], ...JSON.stringify(insertedValues)?.match(tokenPattern) ?? []];
  let prefix = "\u0000comfy-number:";
  while (tokens.some(token => token.startsWith('"') && (JSON.parse(token) as string).includes(prefix))) prefix += ":";
  const numbers: string[] = [];
  const copy = JSON.parse(content.replace(tokenPattern, token => {
    if (token.startsWith('"')) return token;
    numbers.push(token);
    return JSON.stringify(prefix + (numbers.length - 1));
  }));
  edit(copy, value => typeof value === "string" && value.startsWith(prefix) ? Number(numbers[Number(value.slice(prefix.length))]) : value);
  return JSON.stringify(copy).replace(/"(?:\\.|[^"\\])*"/g, token => {
    const value = JSON.parse(token) as string;
    return value.startsWith(prefix) ? numbers[Number(value.slice(prefix.length))] : token;
  });
}

/** 옛 판이 보관한 부가정보도 실행 content에는 남기지 않는다. 숫자 원문은 보존한다. */
export function stripComfyEnvelope(content: string): string {
  try {
    const raw = JSON.parse(content);
    if (!record(raw) || !Object.values(raw).some(node => record(node) && record(node._meta) && Object.prototype.hasOwnProperty.call(node._meta, "mvhub"))) return content;
    return editWorkflowNumbers(content, copy => {
      for (const node of Object.values(copy)) if (record(node) && record(node._meta)) {
        delete node._meta.mvhub;
        if (!Object.keys(node._meta).length) delete node._meta;
      }
    });
  } catch {
    if ((content.match(/"(?:\\.|[^"\\])*"(?=\s*:)/g) ?? []).some(token => {
      try { return JSON.parse(token) === "mvhub"; } catch { return false; }
    })) throw new Error("파일을 읽지 못했습니다 — 올바른 ComfyUI 파일인지 확인하세요");
    return content;
  }
}

export function sameComfyWorkflow(left: string, right: string): boolean {
  try {
    const a = stripComfyEnvelope(left), b = stripComfyEnvelope(right);
    if (a === b) return true;
    if (a === left && b === right) return false;
    return editWorkflowNumbers(a, () => {}) === editWorkflowNumbers(b, () => {});
  } catch { return false; }
}

export function strippedComfyConfig(cfg: SceneComfyCfg): SceneComfyCfg {
  const content = stripComfyEnvelope(cfg.content || "");
  if (content === (cfg.content || "")) return cfg;
  const layout = comfySavedLayout(cfg.insideLayout, comfyContentKey(cfg.content || ""));
  return { ...cfg, content, ...(layout ? { insideLayout: { ...layout, contentKey: comfyContentKey(content) } } : {}) };
}

function publicComfyIp(host: string): boolean {
  if (!host.startsWith("[")) {
    if (!/^\d+\.\d+\.\d+\.\d+$/.test(host)) return false;
    const address = host.split(".").reduce((n, octet) => n * 256 + Number(octet), 0);
    const contains = (cidr: string) => {
      const [network, bits] = cidr.split("/"), size = 2 ** (32 - Number(bits));
      const base = network.split(".").reduce((n, octet) => n * 256 + Number(octet), 0);
      return Math.floor(address / size) === Math.floor(base / size);
    };
    // Python 3.14.3 ipaddress 특수 목적 대역·예외: https://github.com/python/cpython/blob/v3.14.3/Lib/ipaddress.py
    return ["192.0.0.9/32", "192.0.0.10/32"].some(contains) || ![
      "0.0.0.0/8", "10.0.0.0/8", "100.64.0.0/10", "127.0.0.0/8", "169.254.0.0/16", "172.16.0.0/12",
      "192.0.0.0/24", "192.0.2.0/24", "192.168.0.0/16", "198.18.0.0/15", "198.51.100.0/24", "203.0.113.0/24", "240.0.0.0/4",
    ].some(contains);
  }
  const [left, right] = host.slice(1, -1).split("::"), head = left ? left.split(":") : [], tail = right ? right.split(":") : [];
  const words = right === undefined ? head : [...head, ...Array(8 - head.length - tail.length).fill("0"), ...tail];
  const address = words.reduce((n, word) => (n << 16n) | BigInt("0x" + word), 0n);
  if (address >> 32n === 0xffffn)
    return publicComfyIp([24n, 16n, 8n, 0n].map(shift => String((address >> shift) & 255n)).join("."));
  const contains = ([prefix, bits]: [string, number]) => {
    const shift = BigInt(128 - bits);
    return address >> shift === BigInt("0x" + prefix.padEnd(32, "0")) >> shift;
  };
  const exceptions: [string, number][] = [["20010001000000000000000000000001", 128], ["20010001000000000000000000000002", 128],
    ["20010003", 32], ["200100040112", 48], ["2001002", 28], ["2001003", 28]];
  const blocked: [string, number][] = [["00000000000000000000000000000001", 128], ["0", 128], ["0064ff9b0001", 48],
    ["0100", 64], ["2001", 23], ["20010db8", 32], ["2002", 16], ["3fff", 20], ["fc", 7], ["fe80", 10]];
  return exceptions.some(contains) || !blocked.some(contains);
}

export const COMFY_SECRET_NAMES: ReadonlySet<string> = new Set(["key", "apikey", "token", "accesstoken", "refreshtoken", "authtoken", "password", "secret", "clientsecret", "authorization", "cookie", "credential", "credentials"]);

/** Public boundaries share these rules; only Export supplies trusted COMBO definitions. */
export function publicComfyConfig(cfg: SceneComfyCfg, trustedMetadata?: ComfyMetadata): SceneComfyCfg {
  const copy = structuredClone(cfg), previous = cleanComfyPublic(cfg.comfyPublic);
  const metadata = trustedMetadata ?? comfyMetadataFor(cfg.content);
  const graph = parseComfyWorkflow(cfg.content || ""), active = comfyCutGraph(cfg, metadata);
  const slots = new Map((previous?.redacted_slots || []).map(slot => [`${slot.node_id}|${slot.field}|${slot.kind}`, slot]));
  for (const [key, value] of Object.entries(copy.paramValues || {}))
    if (key.includes("|") && typeof value === "string" && value !== "" && slots.has(`${key}|input`)) copy.paramValues![key] = "";
  const mediaKeys = new Set(graph.nodes.flatMap(node => node.inputs.filter(input => comfyMediaInput(node, input.field)
    || (["LoadVideo", "VHS_LoadVideo", "VHS_LoadVideoPath"].includes(node.classType) && ["video", "file", "path"].includes(input.field))).map(input => `${node.id}|${input.field}`)));
  for (const node of active.nodes) for (const input of node.inputs)
    if (input.definition && (input.definition.upload || ["IMAGE", "VIDEO", "AUDIO"].includes(input.definition.autogrow?.type ?? input.definition.type))) mediaKeys.add(`${node.id}|${input.field}`);
  for (const param of cfg.params || []) if (["IMAGE", "VIDEO", "AUDIO"].includes(param.inputType?.toUpperCase() || "")) mediaKeys.add(param.key);
  const hasContent = !!cfg.content?.trim();
  const normalized = (field: string) => field.toLowerCase().replace(/[^a-z0-9]/g, "");
  const secret = (field: string) => COMFY_SECRET_NAMES.has(normalized(field));
  const definitions = new Map<string, ComfyInputDefinition | undefined>(active.nodes.flatMap(node => node.inputs.map(input => [`${node.id}|${input.field}`, input.definition] as const)));
  const splitKey = (key: string) => {
    const separator = key.indexOf("|");
    return separator < 0 ? [key, key] : [key.slice(0, separator), key.slice(separator + 1)];
  };
  const pathName = (field: string) => /^(path|filepath|filename|directory)$/.test(normalized(field)) || /(?:path|dir)$/.test(normalized(field));
  const absolutePath = (value: unknown) => typeof value === "string" && /^(?:[A-Za-z]:[\\/]|\\\\|\/)/.test(value);
  const sensitive = (field: string, value: unknown, key?: string) => {
    const name = normalized(field), def = trustedMetadata && key ? definitions.get(key) : undefined;
    const combo = typeof value === "string" && def?.type === "COMBO" && def.choices?.includes(value);
    return secret(field) || (/apikey|token|secret|password|passwd|credential|authorization|cookie|privatekey|accesskey|bearer/.test(name)
      && typeof value !== "number" && typeof value !== "boolean" && !combo)
      || (pathName(field) && absolutePath(value));
  };
  const linkKeys = new Set(graph.links.map(link => `${link.to}|${link.field}`));
  const classified = new Set(active.nodes.flatMap(node => node.inputs.filter(input => input.definition
    && (!input.definition.autogrow || (["IMAGE", "VIDEO", "AUDIO", "STRING", "INT", "FLOAT", "BOOLEAN"].includes(input.definition.autogrow.type)
      && input.definition.autogrow.names.some(name => input.field === `${input.group}.${name}`)))).map(input => `${node.id}|${input.field}`)));
  const values = [...graph.nodes.flatMap(node => node.inputs.map(input => [`${node.id}|${input.field}`, input.value] as const)), ...Object.entries(copy.paramValues || {})];
  const noEvidence = values.some(([key, value]) => splitKey(key)[1]?.includes(".") && value !== undefined && value !== ""
    && typeof value !== "number" && typeof value !== "boolean" && !sensitive(splitKey(key)[1], value, key)
    && !(Array.isArray(value) && linkKeys.has(key)) && !classified.has(key));
  const unparsed = previous?.reason === "unparsed" || (hasContent && (!isComfyApiWorkflow(cfg.content!) || noEvidence));
  let changed = !!previous;
  const mark = (id: string, field: string) => {
    slots.set(`${id}|${field}|input`, { node_id: id, field, kind: "input" }); changed = true;
  };
  const wire = (value: unknown, numberValue: (value: unknown) => unknown) => Array.isArray(value) && value.length === 2
    && ["string", "number"].includes(typeof numberValue(value[0]))
    && graph.nodes.some(node => node.id === String(numberValue(value[0])))
    && Number.isSafeInteger(numberValue(value[1])) && (numberValue(value[1]) as number) >= 0;
  const scrub = (value: unknown, numberValue: (value: unknown) => unknown, onRedact: () => void, inPath = false, pathsOnly = false): unknown => {
    if (wire(value, numberValue)) return value;
    if (inPath && absolutePath(numberValue(value))) { onRedact(); return "<redacted>"; }
    if (Array.isArray(value)) return value.map(item => scrub(item, numberValue, onRedact, inPath, pathsOnly));
    if (record(value)) for (const [key, item] of Object.entries(value)) {
      if (item === null || item === "" || wire(item, numberValue)) continue;
      if (!pathsOnly && sensitive(key, numberValue(item))) { value[key] = "<redacted>"; onRedact(); }
      else value[key] = scrub(item, numberValue, onRedact, inPath || pathName(key), pathsOnly);
    }
    return value;
  };
  const redact = (id: string, field: string, value: unknown, numberValue: (value: unknown) => unknown) => {
    const key = `${id}|${field}`;
    if (value === undefined || value === null || value === "" || wire(value, numberValue)) return value;
    if (sensitive(field, numberValue(value), key) || (mediaKeys.has(key) && !Array.isArray(value) && !record(value))) {
      mark(id, field); return "";
    }
    return scrub(value, numberValue, () => mark(id, field), pathName(field));
  };
  if (unparsed || !hasContent) {
    if (unparsed) { copy.content = ""; changed = true; }
    copy.paramValues = {}; copy.params = [];
  } else {
    copy.content = editWorkflowNumbers(cfg.content!, (raw, numberValue) => {
      for (const [id, node] of Object.entries(raw)) {
        for (const key of Object.keys(node)) if (!["class_type", "inputs", "_meta"].includes(key)) delete node[key];
        const title = record(node._meta) ? node._meta.title : undefined;
        if (typeof numberValue(title) === "string") node._meta = { title }; else delete node._meta;
        for (const [field, value] of Object.entries(node.inputs || {})) node.inputs[field] = redact(id, field, value, numberValue);
      }
    });
    copy.paramValues = Object.fromEntries(Object.entries(copy.paramValues || {}).map(([key, value]) => {
      const [id, field] = splitKey(key);
      if (key.includes("|") && typeof value === "string" && value !== "" && slots.has(`${key}|input`)) return [key, ""];
      return [key, redact(id, field ?? key, value, item => item) as string | number | boolean];
    }));
    if (copy.params) copy.params = copy.params.filter(param => {
      const field = splitKey(param.key)[1];
      if (mediaKeys.has(param.key) || slots.has(`${param.key}|input`) || secret(field)) return false;
      // 목록이 아닌 choices(숫자·불리언·객체 등 손상·위조)는 그 설명 행을 공개 사본에서 뺀다 — 백엔드와 같은 규칙
      if (param.choices != null && !Array.isArray(param.choices)) return false;
      if ((param.choices ?? []).some(value => sensitive(field, value, param.key))) return false;
      let nestedRedaction = false;
      scrub(param.choices, item => item, () => { nestedRedaction = true; }, pathName(field));
      return !nestedRedaction;
    });
  }
  scrub(copy, item => item, () => { changed = true; }, false, true);
  const publicOutput = (url: string | undefined) => {
    if (url && /^(?:asset-sync:|\/api\/asset-sync\/files\/)[0-9a-f]{32}$/.test(url)) return true;
    if (!url || !/^https?:\/\//i.test(url)) return false;
    try {
      const parsed = new URL(url), host = parsed.hostname.toLowerCase();
      return !parsed.username && !parsed.password && !/^https?:\/\/[^/?#]*@/i.test(url) && publicComfyIp(host);
    } catch { return false; }
  };
  delete copy.error;
  if (copy.output && !publicOutput(copy.output.url)) copy.output = null;
  if (copy.outputs) copy.outputs = copy.outputs.flatMap(output => {
    if (!output.url || publicOutput(output.url)) return [output];
    const { url: _omitted, ...kept } = output;
    return kept.saved_generation_id || kept.kind === "text" ? [kept] : [];
  });
  if (changed) copy.comfyPublic = { v: 1, redacted: true,
    rerun_blocked: unparsed || !!previous?.rerun_blocked || [...slots.values()].some(slot => slot.kind === "input"),
    redacted_slots: [...slots.values()].sort((a, b) => `${a.node_id}|${a.field}|${a.kind}`.localeCompare(`${b.node_id}|${b.field}|${b.kind}`)),
    ...(unparsed ? { reason: "unparsed" as const } : {}) };
  return copy;
}

export function comfyCutGraph(cfg: SceneComfyCfg | undefined, metadata = comfyMetadataFor(cfg?.content)) {
  let content = cfg?.content || "";
  try { if (cfg) content = comfyRunContent(cfg); } catch { /* 손상 안내와 함께 원본을 보여 주되 실행은 거절한다. */ }
  const planned = Object.entries(cfg?.inputGroupPlan ?? {}).flatMap(([key, plan]) => isComfyInputKey(key) && Array.isArray(plan?.fields)
    ? plan.fields.filter(field => typeof field === "string").map(field => `${key.split("|")[0]}|${field}`) : []);
  // Missing planned sockets must also exist in the derived inside view, without editing the workflow.
  return comfyActiveGraph(parseComfyWorkflow(content), metadata ?? {}, cfg?.paramValues, new Set([...comfyCutKeys(cfg?.cutLinks), ...planned]));
}

/** 활성 정의에서 실제 Ref/Text로 대신할 수 있는 원래 선만 고른다. */
export function comfyCuttableKeys(cfg: SceneComfyCfg, metadata = comfyMetadataFor(cfg.content)) {
  const graph = comfyCutGraph(cfg, metadata), inactive = comfyInactiveSources(parseComfyWorkflow(cfg.content || ""), graph);
  return new Set(graph.nodes.flatMap(node => {
    const meta = ownEntry(metadata ?? {}, node.classType);
    if (node.id.includes(":") || inactive.has(node.id) || !meta?.input_definitions || meta.incomplete) return [];
    const values = { ...Object.fromEntries(node.inputs.map(input => [input.field, input.value])),
      ...Object.fromEntries(Object.entries(cfg.paramValues ?? {}).filter(([key]) => key.startsWith(node.id + "|")).map(([key, value]) => [key.slice(node.id.length + 1), value])) };
    if (resolveComfyInputs(meta, values).error) return [];
    return node.inputs.flatMap(input => {
      const definition = input.definition, grow = definition?.autogrow;
      const type = grow?.type ?? definition?.type;
      const supported = grow ? grow.injectable && ["IMAGE", "VIDEO", "AUDIO"].includes(grow.type) : definition && !definition.upload && !definition.options && !definition.choices?.length
        && (type === "STRING" || (!definition.widget && ["IMAGE", "VIDEO", "AUDIO"].includes(type ?? "")
          && !["LoadImage", "LoadImageMask", "LoadVideo", "VHS_LoadVideo", "VHS_LoadVideoPath", "LoadAudio"].includes(node.classType)));
      return input.link && !input.link.from.includes(":") && supported ? [`${node.id}|${input.field}`] : [];
    });
  }));
}

/** IDB·허브 수신은 실행 표식을 보존한다. 새 입력 계약의 자료형만 검사하고 정상 씬은 그대로 돌려준다. */
export function cleanSceneComfyBindings(scene: Scene): Scene {
  // 목록이 아닌 깨진 씬은 손대지 않고 그대로 — 여기서 비우면 다음 저장 때 원문이 빈 씬으로 덮일 수 있다(리뷰 5, 2A-1 전과 같은 처리).
  if (!scene || typeof scene !== "object" || !Array.isArray(scene.cards) || !Array.isArray(scene.edges)) return scene;
  let changed = false;
  const cards = scene.cards.map(card => {
    if (!card.comfyCfg) return card;
    const cfg = { ...card.comfyCfg };
    let cfgChanged = false;
    if (cfg.cutLinks !== undefined) {
      cfg.cutLinks = cleanComfyCutLinks(cfg.cutLinks, cfg.content);
      cfgChanged ||= JSON.stringify(cfg.cutLinks) !== JSON.stringify(card.comfyCfg.cutLinks);
    }
    if (cfg.insideLayout !== undefined) {
      cfg.insideLayout = cleanComfyInsideLayout(cfg.insideLayout);
      cfgChanged ||= JSON.stringify(cfg.insideLayout) !== JSON.stringify(card.comfyCfg.insideLayout);
    }
    if (cfg.inputBindingVersion !== undefined) cfg.inputBindingVersion = cleanComfyBindingVersion(cfg.inputBindingVersion);
    if (cfg.inputRoles !== undefined && !comfyNodeBindings(cfg) && cfg.inputNodes === undefined && cfg.inputNodeOf === undefined) {
      cfg.inputRoles = cleanComfyInputRoles(cfg.inputRoles);
      cfgChanged ||= JSON.stringify(cfg.inputRoles) !== JSON.stringify(card.comfyCfg.inputRoles);
    }
    if (cfg.inputRoles !== undefined && cfg.inputBindingVersion === undefined) cfg.inputBindingVersion = -1;
    if (comfyRoleBindings(cfg) && Array.isArray(cfg.paramExposed)) {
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
  input_definitions?: ComfyInputDefinition[];
  incomplete?: boolean;
  input_types: Record<string, string | null>;
  outputs: { index: number; name: string | null; type: string | null }[];
  api_node: boolean | null;
}
export type ComfyMetadata = Record<string, ComfyNodeMetadata>;
export interface ComfyInputDefinition {
  field: string; type: string; required: boolean; forceInput: boolean; widget: boolean; upload?: boolean;
  default?: string | number | boolean; choices?: (string | number)[]; min?: number; max?: number;
  options?: { key: string | number; inputs: ComfyInputDefinition[] }[];
  autogrow?: { names: string[]; min: number; type: string; template_required: boolean; injectable: boolean };
}
export interface ComfyWorkflowInput { field: string; value: unknown; link?: { from: string; output: number }; socket?: boolean;
  definition?: ComfyInputDefinition; group?: string; injectable?: boolean; missing?: boolean }
export interface ComfyWorkflowNode { id: string; classType: string; title: string; inputs: ComfyWorkflowInput[] }
export interface ComfyWorkflowGraph {
  drawable: boolean;
  nodes: ComfyWorkflowNode[];
  links: { from: string; output: number; to: string; field: string }[];
}

// Transient definitions are scoped to the signed-in hub; never part of scene storage or Undo.
let metadataEpoch = 0;
const metadataCache = new Map<string, ComfyMetadata>();
const metadataListeners = new Set<() => void>();
export const comfyMetadataScope = () => JSON.stringify([getConnectionKey(), getAccountNamespace(), getAuthToken(), metadataEpoch]);
const metadataKey = (content: string) => JSON.stringify([comfyMetadataScope(), content]);
let metadataRevision = 0;
export const subscribeComfyMetadata = (listener: () => void) => { metadataListeners.add(listener); return () => { metadataListeners.delete(listener); }; };
export const comfyMetadataRevision = () => metadataRevision;
export function invalidateComfyMetadata() { metadataCache.clear(); metadataEpoch++; metadataRevision++; metadataListeners.forEach(listener => listener()); }
export function cacheComfyMetadata(content: string, metadata: ComfyMetadata) {
  const key = metadataKey(content);
  if (!metadataCache.has(key) && metadataCache.size >= 64) metadataCache.delete(metadataCache.keys().next().value!);
  metadataCache.set(key, metadata); metadataRevision++; metadataListeners.forEach(listener => listener());
}
export const comfyMetadataFor = (content = "") => metadataCache.get(metadataKey(content));

const groupPlanBad = "Comfy 입력 채움 계획이 손상되었습니다 — API 파일을 다시 넣으세요";
export const COMFY_GROUP_DEFINITION_MESSAGE = "ComfyUI 입력 정의가 바뀌었습니다 — 옵션을 되돌리거나 안쪽에서 해당 Ref 역할을 지우거나 API 파일을 다시 넣으세요. 노드 업데이트 뒤에도 이 안내가 나올 수 있습니다";

function comfyGroupPlanShapeError(cfg: SceneComfyCfg): string | undefined {
  const plan = cfg.inputGroupPlan;
  if (plan === undefined) return cfg.inputBindingVersion === 4 ? t(groupPlanBad) : undefined;
  if (cfg.inputBindingVersion !== 4 || !record(plan) || !Object.keys(plan).length
    || new TextEncoder().encode(JSON.stringify(plan)).length > 256 * 1024) return t(groupPlanBad);
  for (const [key, entry] of Object.entries(plan)) {
    if (!isComfyInputKey(key) || key.split(/[|.]/).some(part => ["__proto__", "constructor", "prototype"].includes(part))
      || !record(entry) || Object.keys(entry).some(key => !["fields", "required", "end", "definitionKey"].includes(key))
      || !Array.isArray(entry.fields) || !entry.fields.length || entry.fields.length > 10000
      || entry.fields.some(field => typeof field !== "string" || !field.startsWith(key.split("|")[1] + ".")
        || field.split(".").some(part => ["__proto__", "constructor", "prototype"].includes(part)))
      || new Set(entry.fields).size !== entry.fields.length || !Array.isArray(entry.required)
      || JSON.stringify(entry.required) !== JSON.stringify(entry.fields.filter(field => entry.required.includes(field)))
      || !Number.isSafeInteger(entry.end) || entry.end < -1 || typeof entry.definitionKey !== "string" || !/^[a-f0-9]{64}$/.test(entry.definitionKey)) return t(groupPlanBad);
  }
}

/** Definition identity excludes wiring, titles and metadata cache provenance. */
export function comfyGroupDefinition(cfg: SceneComfyCfg, key: string, metadata = comfyMetadataFor(cfg.content)) {
  const [id, field] = key.split("|"), node = parseComfyWorkflow(cfg.content || "").nodes.find(node => node.id === id);
  if (!node) return undefined;
  const values = { ...Object.fromEntries(node.inputs.map(input => [input.field, input.value])),
    ...Object.fromEntries(Object.entries(cfg.paramValues ?? {}).filter(([key]) => key.startsWith(id + "|")).map(([key, value]) => [key.slice(id.length + 1), value])) };
  const resolved = resolveComfyInputs(ownEntry(metadata ?? {}, node.classType), values);
  const grow = resolved.active.get(field)?.autogrow;
  if (resolved.error || !grow?.injectable || !["IMAGE", "VIDEO", "AUDIO"].includes(grow.type)) return undefined;
  const identity = { class_type: node.classType,
    options: [...resolved.active].filter(([, definition]) => definition.options).map(([path]) => [path, values[path]]),
    names: grow.names, type: grow.type, min: grow.min, template_required: grow.template_required, injectable: grow.injectable };
  return { grow, definitionKey: sha256Js(new TextEncoder().encode(JSON.stringify(identity))) };
}

export function comfyGroupPlanError(cfg: SceneComfyCfg, metadata = comfyMetadataFor(cfg.content)): string | undefined {
  const shape = comfyGroupPlanShapeError(cfg);
  if (shape || cfg.inputGroupPlan === undefined) return shape;
  for (const [key, entry] of Object.entries(cfg.inputGroupPlan)) {
    if (ownEntry(cfg.inputRoles ?? {}, key) !== "multimodal" || !ownEntry(cfg.inputNodeOf ?? {}, key)) return t(groupPlanBad);
    const definition = comfyGroupDefinition(cfg, key, metadata);
    if (!definition || definition.definitionKey !== entry.definitionKey) return t(COMFY_GROUP_DEFINITION_MESSAGE);
    const names = definition.grow.names.map(name => `${key.split("|")[1]}.${name}`);
    if (entry.end >= names.length || entry.fields.some(field => !names.includes(field))
      || (!definition.grow.template_required && entry.required.length)
      || (definition.grow.template_required && entry.fields.some(field => names.indexOf(field) <= entry.end && !entry.required.includes(field)))) return t(groupPlanBad);
  }
}

/** Explicit role/node deletion is the only edit that drops an owned plan. */
export function pruneComfyGroupPlan(cfg: SceneComfyCfg): void {
  if (!cfg.inputGroupPlan) return;
  const plan = Object.fromEntries(Object.entries(cfg.inputGroupPlan).filter(([key]) => cfg.inputRoles?.[key] === "multimodal" && cfg.inputNodes?.some(node => node.kind === "ref" && node.id === cfg.inputNodeOf?.[key])));
  if (Object.keys(plan).length) cfg.inputGroupPlan = plan;
  else { delete cfg.inputGroupPlan; if (cfg.inputBindingVersion === 4) cfg.inputBindingVersion = 3; }
}

export function resolveComfyInputs(meta: ComfyNodeMetadata | undefined, values: Record<string, unknown>) {
  const active = new Map<string, ComfyInputDefinition>(), all = new Set<string>(), claimed = new Set<string>();
  let error = !meta?.input_definitions || meta.incomplete ? "노드 정보 불완전 — 입력 지원을 확인할 수 없습니다" : undefined;
  const walk = (definitions: ComfyInputDefinition[], prefix = "", enabled = true) => {
    for (const definition of definitions) {
      const path = prefix + definition.field;
      const paths = definition.autogrow ? definition.autogrow.names.map(name => `${path}.${name}`) : [path];
      paths.forEach(path => all.add(path));
      if (enabled) {
        if (claimed.has(path) || paths.some(path => claimed.has(path))) error = "모호한 입력 경로";
        active.set(path, definition);
        [path, ...paths].forEach(path => claimed.add(path));
      }
      if (definition.options) {
        const match = definition.options.find(option => option.key === ownEntry(values, path));
        if (enabled && !match) error = "모델 선택값을 확인할 수 없습니다";
        for (const option of definition.options) walk(option.inputs, path + ".", enabled && option === match);
      }
    }
  };
  if (!error) walk(meta!.input_definitions!);
  const expanded = new Set(active.keys());
  for (const [path, definition] of active) definition.autogrow?.names.forEach(name => expanded.add(`${path}.${name}`));
  return { active, inactive: new Set([...all].filter(path => !expanded.has(path))), error };
}

/** 메타 실패만으로 저장 값을 지우게 하지 않는다. 알려진 비활성 분기 값도 옵션 복귀 때 재사용한다. */
export function comfyUnappliedValueKeys(content: string, values: Record<string, string | number | boolean> = {}, metadata = comfyMetadataFor(content), cutLinks?: unknown): string[] {
  const graph = parseComfyWorkflow(content);
  if (!graph.drawable) return [];
  const nodes = new Map(graph.nodes.map(node => [node.id, node]));
  const resolved = new Map(graph.nodes.map(node => {
    const effective = Object.fromEntries(node.inputs.map(input => [input.field, input.value]));
    for (const [key, value] of Object.entries(values)) if (key.startsWith(node.id + "|")) {
      const field = key.slice(node.id.length + 1);
      if (!Array.isArray(ownEntry(effective, field))) Object.defineProperty(effective, field, { value, enumerable: true, configurable: true });
    }
    return [node.id, resolveComfyInputs(ownEntry(metadata ?? {}, node.classType), effective)] as const;
  }));
  return Object.keys(values).filter(key => {
    const [id, field] = key.split("|"), node = nodes.get(id);
    if (!node) return true;
    const inputs = resolved.get(id)!;
    const input = node.inputs.find(input => input.field === field);
    if (input) return !!input.link && !comfyCutKeys(cutLinks).includes(key) && !inputs.inactive.has(field);
    if (ownEntry(metadata ?? {}, node.classType)?.incomplete === true) return true;
    return !inputs.error && !inputs.active.has(field) && !inputs.inactive.has(field);
  });
}

export function comfyActiveGraph(graph: ComfyWorkflowGraph, metadata: ComfyMetadata, overrides: Record<string, string | number | boolean> = {}, cutLinks: ReadonlySet<string> = new Set()): ComfyWorkflowGraph {
  const nodes = graph.nodes.map(node => {
    const meta = ownEntry(metadata, node.classType);
    const values = Object.fromEntries(node.inputs.map(input => [input.field, input.value]));
    for (const [key, value] of Object.entries(overrides)) if (key.startsWith(node.id + "|")) {
      const field = key.slice(node.id.length + 1);
      if (!Array.isArray(ownEntry(values, field))) Object.defineProperty(values, field, { value, enumerable: true, configurable: true });
    }
    const resolved = resolveComfyInputs(meta, values);
    if (resolved.error) return node;
    const original = new Map(node.inputs.map(input => [input.field, input]));
    const inputs: ComfyWorkflowInput[] = [];
    for (const [field, definition] of resolved.active) {
      const grow = definition.autogrow;
      if (grow) {
        const last = Math.max(-1, ...grow.names.flatMap((name, index) => original.has(`${field}.${name}`) ? [index] : []));
        for (const [index, name] of grow.names.entries()) {
          const path = `${field}.${name}`, input = original.get(path);
          if (input || index === last + 1 || cutLinks.has(`${node.id}|${path}`)) inputs.push({ ...(input ?? { field: path, value: undefined }), socket: true, definition, group: field,
            injectable: !node.id.includes(":") && grow.injectable, missing: !input });
          original.delete(path);
        }
      } else {
        const input = original.get(field);
        inputs.push({ ...(input ?? { field, value: undefined }), definition, missing: !input,
          socket: !!input?.link || (!definition.widget && !(definition.type === "STRING" && cutLinks.has(`${node.id}|${field}`))),
          injectable: !node.id.includes(":") && !input && !definition.widget && ["IMAGE", "VIDEO", "AUDIO"].includes(definition.type)
            && !["LoadImage", "LoadImageMask", "LoadVideo", "VHS_LoadVideo", "VHS_LoadVideoPath", "LoadAudio"].includes(node.classType) });
        original.delete(field);
      }
    }
    for (const input of original.values()) if (!resolved.inactive.has(input.field)) inputs.push(input);
    return { ...node, inputs };
  });
  const allowed = new Set(nodes.flatMap(node => node.inputs.filter(input => input.link).map(input => `${node.id}|${input.field}`)));
  return { ...graph, nodes, links: graph.links.filter(link => allowed.has(`${link.to}|${link.field}`)) };
}

export const comfyIsSocket = (input: ComfyWorkflowInput) => !!input.link || input.socket === true;

export function comfyInactiveSources(original: ComfyWorkflowGraph, active: ComfyWorkflowGraph) {
  const remaining = new Map<string, Set<string>>(), upstream = new Map(active.nodes.map(node => [node.id, node.inputs.flatMap(input => input.link ? [input.link.from] : [])]));
  for (const link of active.links) { const consumers = remaining.get(link.from) ?? new Set<string>(); consumers.add(link.to); remaining.set(link.from, consumers); }
  const present = new Set(active.links.map(link => `${link.to}|${link.field}`));
  const pending = original.links.filter(link => !present.has(`${link.to}|${link.field}`)).map(link => link.from), dead = new Set<string>();
  while (pending.length) {
    const id = pending.pop()!;
    if (dead.has(id) || [...(remaining.get(id) ?? [])].some(consumer => !dead.has(consumer))) continue;
    dead.add(id); pending.push(...(upstream.get(id) ?? []));
  }
  return dead;
}

export function comfyNeedsDynamicInputs(content: string, values: Record<string, unknown>, media: { target?: { node_id: string; field?: string; group?: string } }[]) {
  const graph = parseComfyWorkflow(content), metadata = comfyMetadataFor(content);
  if (media.some(item => item.target && (item.target.group !== undefined || !graph.nodes.some(node => node.id === item.target!.node_id && comfyMediaInput(node, item.target!.field ?? ""))))) return true;
  return Object.entries(values).some(([key, value]) => {
    const [id, field] = key.split("|"), node = graph.nodes.find(node => node.id === id);
    if (!node) return false;
    const input = node.inputs.find(input => input.field === field);
    const effective = { ...Object.fromEntries(node.inputs.map(input => [input.field, input.value])),
      ...Object.fromEntries(Object.entries(values).filter(([key]) => key.startsWith(id + "|")).map(([key, value]) => [key.slice(id.length + 1), value])) };
    const definition = resolveComfyInputs(ownEntry(metadata ?? {}, node.classType), effective).active.get(field);
    return !input || (!!definition?.options && input.value !== value);
  });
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
export function comfyPromptKeys(cfg: SceneComfyCfg | undefined, metadata = comfyMetadataFor(cfg?.content)): ReadonlySet<string> {
  const graph = comfyCutGraph(cfg, metadata);
  return new Set(Object.entries(cleanComfyInputRoles(cfg?.inputRoles)).flatMap(([key, role]) => {
    const [id, field] = key.split("|");
    const node = graph.nodes.find(item => item.id === id);
    if (role !== "prompt" || !node || comfyMediaInput(node, field)) return [];
    const input = node.inputs.find(item => item.field === field);
    if (input?.link || (input && input.value !== undefined && typeof input.value !== "string")) return [];
    const meta = ownEntry(metadata ?? {}, node.classType);
    if (meta?.input_definitions) {
      const values = { ...Object.fromEntries(node.inputs.map(item => [item.field, item.value])),
        ...Object.fromEntries(Object.entries(cfg?.paramValues ?? {}).filter(([key]) => key.startsWith(id + "|")).map(([key, value]) => [key.slice(id.length + 1), value])) };
      const resolved = resolveComfyInputs(meta, values), definition = resolved.active.get(field);
      return !resolved.error && definition?.type === "STRING" && !definition.upload && !definition.autogrow && !definition.choices?.length ? [key] : [];
    }
    const param = cfg?.params?.find(item => item.key === key);
    return (input || comfyCutKeys(cfg?.cutLinks).includes(key)) && param?.type === "text" && param.inputType === "STRING" && !param.choices?.length ? [key] : [];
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
    const activeOrder = node.inputs.some(input => input.definition) ? node.inputs.map(input => input.field) : undefined;
    const own = (field: string) => defined.includes(field) ? field : field.split(".")[0];
    const rank = (field: string) => { if (activeOrder) return activeOrder.indexOf(field); const at = defined.indexOf(own(field)); return at < 0 ? defined.length : at; };
    const widget = (input: ComfyWorkflowInput) => Number(input.definition?.widget ?? COMFY_WIDGET_TYPE.test(ownEntry(types, own(input.field)) ?? ""));
    const inputs = node.inputs.map((input, index) => ({ input, index }))
      .sort((a, b) => Number(!comfyIsSocket(a.input)) - Number(!comfyIsSocket(b.input)) || (comfyIsSocket(a.input) ? widget(a.input) - widget(b.input) : 0)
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
  inputs?: { ref?: { x: number; y: number }; text?: { x: number; y: number } };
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
  let inputs: ComfyInsideLayout["inputs"];
  if (raw.inputs !== undefined) {
    if (!plain(raw.inputs) || Object.keys(raw.inputs).some(key => key !== "ref" && key !== "text")) return;
    inputs = {};
    for (const key of ["ref", "text"] as const) {
      const point = raw.inputs[key];
      if (point === undefined) continue;
      if (!plain(point) || !coordinate(point.x) || !coordinate(point.y)) return;
      inputs[key] = { x: point.x, y: point.y };
    }
  }
  return { v: 1, contentKey: raw.contentKey, source: raw.source, nodes: Object.fromEntries(entries.sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)), ...(groups?.length ? { groups } : {}), ...(inputs ? { inputs } : {}) };
}

export const COMFY_NODE_WIDTH = 300;
export const COMFY_ROW_HEIGHT = 20;
export const COMFY_HEADER_HEIGHT = 30;
export const COMFY_INPUT_NODE = { width: 200, height: 84, header: COMFY_HEADER_HEIGHT, socketY: 68, gap: 112, offsetX: 240 } as const;
export const COMFY_VALUE_HEIGHT = 22;
export const comfyMultiline = (field: string, value: unknown, type?: string | null) => typeof value === "string"
  && (value.includes("\n") || value.length > 80 || (type !== "COMBO" && /text|prompt|positive|negative|string/i.test(field)));

export function comfyLayoutShape(graph: ComfyWorkflowGraph, metadata: ComfyMetadata) {
  let y = 0;
  const nodes: LayoutNode[] = graph.nodes.map((node) => {
    const sockets = Math.max(node.inputs.filter(comfyIsSocket).length, comfyOutputs(node, graph, metadata).length);
    const widgets = node.inputs.filter((input) => !comfyIsSocket(input)).reduce((height, input) => height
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
