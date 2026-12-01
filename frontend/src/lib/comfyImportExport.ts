import { comfyGroupDefinition, comfyGroupPlanError, comfyNodeBindings, type ComfyInputGroupPlan } from "./comfyWorkflow";
import type { SceneCard, SceneComfyCfg, SceneEdge } from "./scenes";
import type { Generation } from "../types";
import type { ComfyParseResult } from "./comfyApi";
import { comfyApi } from "./comfyApi";
import { collectSceneComfyValues, upgradeComfyInputNodes } from "./sceneComfyInputs";
import { comfyBound, comfyMultimodalSlots } from "./sceneEdges";
import { ownEntry } from "./ownEntry";
import { t } from "./i18n";
import { HttpError } from "./http";
import { cacheComfyMetadata, cleanComfyInsideLayout, cleanComfyPublic, comfyContentKey, comfyCutGraph,
  comfyEditableValue, comfyFileValues, comfyInputNodesError, comfyInputNodeNamed, comfyMetadataFor, comfyMetadataScope, comfyPromptKeys,
  comfyRunContent, comfySavedLayout, editWorkflowNumbers, isComfyApiWorkflow, parseComfyWorkflow,
  publicComfyConfig, stripComfyEnvelope, strippedComfyConfig } from "./comfyWorkflow";

export { sameComfyWorkflow, strippedComfyConfig } from "./comfyWorkflow";

const plain = (x: unknown): x is Record<string, unknown> => !!x && typeof x === "object" && !Array.isArray(x)
  && (Object.getPrototypeOf(x) === Object.prototype || Object.getPrototypeOf(x) === null);
const allowed = (x: Record<string, unknown>, keys: string[]) => Object.keys(x).every(key => keys.includes(key));
const coord = (x: unknown) => typeof x === "number" && Number.isFinite(x) && Math.abs(x) <= 1e6;
const invalidMessage = "파일의 MV Hub 설정을 읽지 못해 워크플로만 넣었습니다";
const envelopeKeys = ["v", "inputBindingVersion", "inputNodes", "inputNodeOf", "inputRoles", "paramExposed", "insideLayout", "comfyPublic"];

class ComfyExportInputError extends Error {}

export function comfyExportErrorMessage(reason: unknown): string {
  if (reason instanceof ComfyExportInputError) return reason.message;
  if (reason instanceof HttpError && [404, 405].includes(reason.status)) return "허브를 업데이트한 뒤 다시 저장하세요";
  if (reason instanceof Error && reason.name === "AbortError") return "저장 대상이 변경되었습니다 — 다시 저장하세요";
  const message = reason instanceof HttpError ? reason.detail : reason instanceof Error ? reason.message : "";
  return /[가-힣]/.test(message) && !/[A-Za-z|]/.test(message.replace(/ComfyUI/g, "")) ? message
    : "파일을 만들지 못했습니다 — 입력과 연결을 확인하고 다시 저장하세요";
}

function exportInputError(cfg: SceneComfyCfg, key?: string): Error {
  if (!key) return new ComfyExportInputError(t("입력 연결과 값을 확인한 뒤 다시 저장하세요"));
  const [id, field] = key.split("|"), node = parseComfyWorkflow(cfg.content || "").nodes.find(node => node.id === id);
  const label = cfg.params?.find(param => param.key === key)?.label;
  return new ComfyExportInputError(t('"{node}" 노드의 "{field}" 입력을 확인하세요')
    .replace("{node}", node?.title || t("이름 없는 노드")).replace("{field}", label && !label.includes("|") ? label : field));
}

function safeTree(x: unknown, depth = 0): boolean {
  if (depth > 8) return false;
  if (x === null || typeof x !== "object") return typeof x !== "number" || Number.isFinite(x);
  if (!Array.isArray(x) && !plain(x)) return false;
  return Object.entries(x).every(([key, value]) => !["__proto__", "constructor", "prototype"].includes(key) && safeTree(value, depth + 1));
}

export function comfyExportFilename(name: string): string {
  let base = name.replace(/[\\/:*?"<>|\u0000-\u001f\u007f]/g, "_").trim().replace(/[. ]+$/g, "");
  while (/\.json$/i.test(base)) base = base.slice(0, -5).replace(/[. ]+$/g, "");
  if (!base) base = "ComfyUI";
  if (/^(CON|PRN|AUX|NUL|COM[1-9¹²³]|LPT[1-9¹²³])(?:\.|$)/i.test(base)) base = "_" + base;
  return base + ".json";
}

/** 외부 파일의 부가정보는 하나라도 틀리면 통째로 버린다. */
export function readComfyEnvelope(source: string, parsed: Pick<ComfyParseResult, "candidates" | "node_metadata">): {
  content: string; cfg?: SceneComfyCfg; message?: string;
} {
  const content = stripComfyEnvelope(source);
  let raw: unknown;
  try { raw = JSON.parse(source); } catch { return { content }; }
  if (!plain(raw)) return { content };
  const found = Object.values(raw).flatMap(node => plain(node) && plain(node._meta) && Object.prototype.hasOwnProperty.call(node._meta, "mvhub") ? [node._meta.mvhub] : []);
  if (!found.length) return { content };
  const value = found[0];
  const v2 = found.some(item => plain(item) && item.v === 2);
  const fail = (message = invalidMessage) => {
    if (v2) throw new Error(t("ComfyUI 파일의 입력 설정을 확인하지 못했습니다 — 노드 정보를 확인하거나 API 파일을 다시 넣으세요"));
    return { content, message: t(message) };
  };
  if (found.length !== 1 || !plain(value) || !safeTree(value) || new TextEncoder().encode(JSON.stringify(value)).length > 256 * 1024) return fail();
  if (Number.isInteger(value.v) && (value.v as number) > 2) return fail("새 판 MV Hub 설정입니다 — 업데이트 뒤 다시 넣어 주세요. 워크플로만 넣었습니다");
  if (!allowed(value, v2 ? [...envelopeKeys, "inputGroupPlan"] : envelopeKeys) || (v2 ? value.v !== 2 || value.inputBindingVersion !== 4 : value.v !== 1 || value.inputBindingVersion !== 3) || !Array.isArray(value.inputNodes)
    || !plain(value.inputRoles) || !plain(value.inputNodeOf) || !Array.isArray(value.paramExposed) || !isComfyApiWorkflow(content)) return fail();
  if (value.inputNodes.some(node => !plain(node) || !allowed(node, ["id", "kind", "x", "y", "label"])
    || !coord(node.x) || !coord(node.y) || (node.label !== undefined && (typeof node.label !== "string" || !comfyInputNodeNamed({ label: node.label }))))) return fail();
  const cfg: SceneComfyCfg = { content, inputBindingVersion: v2 ? 4 : 3,
    ...(v2 ? { inputGroupPlan: structuredClone(value.inputGroupPlan) as ComfyInputGroupPlan } : {}), inputNodes: structuredClone(value.inputNodes) as SceneComfyCfg["inputNodes"],
    inputRoles: { ...value.inputRoles } as SceneComfyCfg["inputRoles"], inputNodeOf: { ...value.inputNodeOf } as Record<string, string>,
    paramExposed: [...value.paramExposed] as string[] };
  if (comfyInputNodesError(cfg) || Object.keys(value.inputRoles).length !== Object.keys(value.inputNodeOf).length
    || Object.keys(value.inputNodeOf).some(key => !Object.prototype.hasOwnProperty.call(value.inputRoles, key))) return fail();
  const metadata = parsed.node_metadata ?? {}, graph = comfyCutGraph(cfg, metadata);
  if (comfyGroupPlanError(cfg, metadata)) return fail();
  const inputs = new Map<string, (typeof graph.nodes)[number]["inputs"][number]>(graph.nodes.flatMap(node => node.inputs.map(input => [`${node.id}|${input.field}`, input] as const)));
  const media = new Set(comfyMultimodalSlots(cfg, metadata).map(slot => slot.key));
  const prompts = comfyPromptKeys(cfg, metadata);
  for (const [key, role] of Object.entries(cfg.inputRoles!)) {
    const input = inputs.get(key);
    const node = graph.nodes.find(node => node.id === key.split("|")[0]);
    const definition = node && ownEntry(metadata, node.classType);
    if (!definition?.input_definitions || definition.incomplete || input?.link
      || (role === "multimodal" ? !media.has(key) : !input?.definition || !prompts.has(key))) return fail();
  }
  if (cfg.paramExposed!.length > 10000 || new Set(cfg.paramExposed).size !== cfg.paramExposed!.length
    || cfg.paramExposed!.some(key => typeof key !== "string" || Object.prototype.hasOwnProperty.call(value.inputRoles, key)
      || !inputs.get(key)?.definition?.widget || inputs.get(key)?.definition?.upload || inputs.get(key)?.link || !comfyEditableValue(inputs.get(key)?.value))) return fail();
  if (value.insideLayout !== undefined) {
    const layout = cleanComfyInsideLayout(value.insideLayout);
    if (!layout) return fail();
    cfg.insideLayout = { ...layout, contentKey: comfyContentKey(content) };
  }
  if (value.comfyPublic !== undefined) {
    const mark = cleanComfyPublic(value.comfyPublic), original = parseComfyWorkflow(content);
    if (!mark || mark.redacted_slots.some(slot => !original.nodes.some(node => node.id === slot.node_id && node.inputs.some(input => input.field === slot.field)))) return fail();
    cfg.comfyPublic = mark;
  }
  const keys = new Set([...cfg.paramExposed!, ...Object.keys(cfg.inputRoles!).filter(key => cfg.inputRoles![key] === "prompt")]);
  const candidates = new Map(parsed.candidates.map(item => [`${item.node_id}|${item.field}`, item]));
  cfg.params = [...keys].flatMap(key => {
    const input = inputs.get(key), candidate = candidates.get(key), def = input?.definition;
    if (!def || !comfyEditableValue(input.value)) return [];
    return [{ key, label: candidate?.label ?? key, type: typeof input.value === "boolean" ? "bool" as const : typeof input.value === "number" ? "number" as const : "text" as const,
      inputType: def.type, ...(def.choices?.length ? { choices: def.choices } : {}) }];
  });
  const file = comfyFileValues(parseComfyWorkflow(content));
  cfg.paramValues = Object.fromEntries([...keys].flatMap(key => ownEntry(file, key) !== undefined ? [[key, file[key]]] : []));
  cfg.inputNodes = cfg.inputNodes!.map(node => ({ ...node, ...(node.label !== undefined ? { label: node.label.trim() } : {}) }));
  const refs = cfg.inputNodes!.filter(node => node.kind === "ref").length;
  return { content, cfg, message: t(refs ? "ComfyUI 파일을 넣었습니다 · 옵션 {options} · 입력 {inputs} · Ref 그림 {refs}개를 이어 주세요"
    : "ComfyUI 파일을 넣었습니다 · 옵션 {options} · 입력 {inputs}")
    .replace("{options}", String(cfg.paramExposed!.length)).replace("{inputs}", String(cfg.inputNodes!.length))
    .replace("{refs}", String(refs)) };
}

export async function exportComfyWorkflow(cardId: string, cards: SceneCard[], edges: SceneEdge[], genData: Record<string, Generation>,
  refParents: Record<string, string[]>, isCurrent: () => boolean = () => true) {
  const scope = comfyMetadataScope();
  const bound = comfyBound(cards.find(card => card.id === cardId)?.comfyCfg);
  const exportCards = cards.map(card => card.id === cardId && comfyNodeBindings(card.comfyCfg) ? { ...card,
    comfyCfg: { ...card.comfyCfg, inputNodeOf: Object.fromEntries(Object.entries(card.comfyCfg.inputNodeOf ?? {})
      .filter(([key]) => Object.prototype.hasOwnProperty.call(card.comfyCfg!.inputRoles ?? {}, key))) } } : card);
  const upgraded = upgradeComfyInputNodes(cardId, exportCards, edges, genData);
  const cfg = strippedComfyConfig(upgraded.cfg), candidateCards = cards.map(card => card.id === cardId ? { ...card, comfyCfg: cfg } : card);
  const metadata = comfyMetadataFor(upgraded.cfg.content);
  if (cfg.content !== upgraded.cfg.content && metadata) cacheComfyMetadata(cfg.content || "", metadata);
  const media = new Set(comfyMultimodalSlots(cfg, metadata).map(slot => slot.key)), prompts = comfyPromptKeys(cfg, metadata);
  const badRole = Object.entries(cfg.inputRoles ?? {}).find(([key, role]) => !(role === "multimodal" ? media : prompts).has(key));
  if (badRole) throw exportInputError(cfg, badRole[0]);
  let drivenParamValues: Record<string, string | number | boolean>;
  try { ({ drivenParamValues } = collectSceneComfyValues(cardId, cfg.paramValues ?? {}, candidateCards, upgraded.edges, refParents)); }
  catch (reason) {
    const keys = [...Object.keys(cfg.paramValues ?? {}), ...comfyCutGraph(cfg, metadata).nodes.flatMap(node => node.inputs.map(input => `${node.id}|${input.field}`))];
    const mentioned = reason instanceof Error ? reason.message.split(/[\s,]+/) : [];
    throw exportInputError(cfg, keys.find(key => mentioned.includes(key)));
  }
  let content = stripComfyEnvelope(comfyRunContent(cfg));
  const response = await comfyApi.export(content, drivenParamValues, bound);
  if (!isCurrent() || scope !== comfyMetadataScope()) throw new DOMException("저장 대상이 변경되었습니다", "AbortError");
  const publicCfg = publicComfyConfig({ ...cfg, content: response.content, cutLinks: undefined, paramValues: {}, params: cfg.params }, response.node_metadata);
  content = stripComfyEnvelope(publicCfg.content || "");
  if (!isComfyApiWorkflow(content)) throw new Error("파일 입력을 확인하지 못했습니다 — ComfyUI 연결을 확인하고 다시 저장하세요");
  cacheComfyMetadata(content, response.node_metadata);
  const graph = comfyCutGraph({ ...cfg, content, paramValues: {}, cutLinks: undefined }, response.node_metadata);
  const exposed = new Set(graph.nodes.flatMap(node => node.inputs.filter(input => input.definition?.widget && !input.definition.upload
    && !input.link && comfyEditableValue(input.value)).map(input => `${node.id}|${input.field}`)));
  const layout = comfySavedLayout(cfg.insideLayout, comfyContentKey(cfg.content || ""));
  const inputNodes = cfg.inputNodes?.map(node => {
    return { id: node.id, kind: node.kind, x: Math.max(-1e6, Math.min(1e6, node.x)), y: Math.max(-1e6, Math.min(1e6, node.y)),
      ...(comfyInputNodeNamed(node) ? { label: node.label!.trim() } : {}) };
  });
  const inputGroupPlan: ComfyInputGroupPlan = {};
  for (const slot of comfyMultimodalSlots(cfg, metadata)) {
    if (!slot.group) continue;
    const definition = comfyGroupDefinition(cfg, slot.key, metadata);
    if (!definition) throw exportInputError(cfg, slot.key);
    const [id, field] = slot.key.split("|");
    const original = parseComfyWorkflow(cfg.content || "").nodes.find(node => node.id === id)!;
    const existing = cfg.inputGroupPlan?.[slot.key];
    const end = existing?.end ?? Math.max(-1, ...definition.grow.names.flatMap((name, index) => original.inputs.some(input => input.field === `${field}.${name}`) ? [index] : []));
    const fields = slot.fields ?? [];
    const required = fields.filter(path => definition.grow.template_required && (existing ? existing.required.includes(path) || slot.cutFields?.includes(path) : slot.cutFields?.includes(path)));
    const remaining = parseComfyWorkflow(content).nodes.find(node => node.id === id);
    if (!remaining) throw exportInputError(cfg, slot.key);
    const last = Math.max(-1, ...definition.grow.names.flatMap((name, index) => remaining.inputs.some(input => input.field === `${field}.${name}`) ? [index] : []));
    const v1Fields = definition.grow.names.slice(last + 1).map(name => `${field}.${name}`);
    // v1 is safe only when it restores the exact same physical fill order.
    if (!required.length && fields.length === v1Fields.length && fields.every((path, index) => path === v1Fields[index])) continue;
    inputGroupPlan[slot.key] = { fields: [...fields], required,
      end, definitionKey: existing?.definitionKey ?? definition.definitionKey };
  }
  const hasPlan = Object.keys(inputGroupPlan).length > 0;
  const envelope = { v: hasPlan ? 2 : 1, inputBindingVersion: hasPlan ? 4 : 3,
    ...(hasPlan ? { inputGroupPlan } : {}), inputNodes, inputRoles: cfg.inputRoles,
    inputNodeOf: cfg.inputNodeOf, paramExposed: [...new Set(cfg.paramExposed ?? [])].filter(key => exposed.has(key) && !cfg.inputRoles?.[key]),
    ...(layout ? { insideLayout: { ...layout, contentKey: comfyContentKey(content) } } : {}),
    ...(publicCfg.comfyPublic ? { comfyPublic: publicCfg.comfyPublic } : {}) };
  const validated = readComfyEnvelope(attachComfyEnvelope(content, envelope), { candidates: [], node_metadata: response.node_metadata });
  if (!validated.cfg) throw new Error("저장할 입력 설정을 확인하지 못했습니다 — 안쪽에서 입력을 확인하세요");
  return { content: attachComfyEnvelope(content, envelope), redacted: !!publicCfg.comfyPublic,
    inputsNeeded: publicCfg.comfyPublic?.redacted_slots.filter(slot => slot.kind === "input").length ?? 0 };
}

export function attachComfyEnvelope(content: string, envelope: unknown): string {
  return editWorkflowNumbers(stripComfyEnvelope(content), copy => {
    const id = Object.keys(copy).sort((a, b) => a < b ? -1 : a > b ? 1 : 0)[0];
    if (!id) throw new Error("저장할 워크플로가 없습니다");
    copy[id]._meta = { ...(plain(copy[id]._meta) ? copy[id]._meta : {}), mvhub: envelope };
  }, envelope);
}
