import type { ComfyParamCandidate, ComfyParseResult } from './comfyApi';
import { comfyMetadataFor, comfyMetadataScope, parseComfyWorkflow, resolveComfyInputs, type ComfyMetadata, type ComfyNodeMetadata } from './comfyWorkflow';
import { t } from './i18n';
import { ownEntry } from './ownEntry';

export interface ComfyDisplayMetadata {
  scope: string;
  metadata: Record<string, Omit<ComfyNodeMetadata, 'api_node'> & { api_node?: boolean | null }>;
  sources: Record<string, { source: 'memory' | 'cache'; checked_at: number | null }>;
}
// Browser memory only. The hub owns persistence; scene/Undo/Export never see this map.
const cache = new Map<string, ComfyDisplayMetadata & { metadata: ComfyMetadata; candidates: ComfyParamCandidate[] }>();
const expiryTimers = new Map<string, ReturnType<typeof setTimeout>>();
const appliedResults = new WeakSet<object>();
const selections = new WeakMap<ComfyMetadata, { remembered: ComfyMetadata; metadata: ComfyMetadata }>();
const emptyMetadata: ComfyMetadata = {};
const listeners = new Set<() => void>();
let revision = 0;
const key = (content: string) => JSON.stringify([comfyMetadataScope(), content]);
export const subscribeComfyDisplay = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };
export const comfyDisplayRevision = () => revision;
export const comfyDisplayFor = (content = '') => cache.get(key(content));

export function comfyDisplayMetadataFor(content = ''): ComfyMetadata {
  const current = comfyMetadataFor(content), remembered = comfyDisplayFor(content)?.metadata;
  if (!remembered) return current ?? emptyMetadata;
  if (!current) return remembered;
  if (Object.keys(remembered).every(name => ownEntry(current, name) && !ownEntry(current, name)!.incomplete)) return current;
  const selected = selections.get(current);
  if (selected?.remembered === remembered) return selected.metadata;
  const metadata = { ...remembered };
  for (const [name, meta] of Object.entries(current ?? {})) if (!meta.incomplete || !ownEntry(metadata, name))
    Object.defineProperty(metadata, name, { value: meta, enumerable: true, configurable: true, writable: true });
  if (selected && Object.keys(metadata).length === Object.keys(selected.metadata).length
    && Object.entries(metadata).every(([name, meta]) => ownEntry(selected.metadata, name) === meta)) {
    selections.set(current, { remembered, metadata: selected.metadata });
    return selected.metadata;
  }
  selections.set(current, { remembered, metadata });
  return metadata;
}

export function cacheComfyDisplayMetadata(content: string, result: Pick<ComfyParseResult, 'node_metadata' | 'display_metadata' | 'metadata_checked_at'> & { candidates?: ComfyParamCandidate[] }, accepted?: ReadonlySet<string>) {
  if (appliedResults.has(result)) return; // API 뒤의 화면 콜백이 이미 반영한 옛 응답을 다시 쓰지 않는다.
  appliedResults.add(result);
  const display = result.display_metadata;
  const cached = comfyDisplayFor(content);
  const previous = display?.scope && cached?.scope && display.scope !== cached.scope ? undefined : cached;
  const metadata = { ...previous?.metadata }, sources = { ...previous?.sources };
  for (const name of Object.keys(sources)) if ((!accepted || accepted.has(name)) && (!ownEntry(result.node_metadata ?? {}, name) || ownEntry(result.node_metadata ?? {}, name)?.incomplete))
    sources[name] = { ...sources[name], source: 'memory' };
  for (const [name, meta] of Object.entries(display?.metadata ?? result.node_metadata ?? {})) {
    if (meta.incomplete || accepted && !accepted.has(name)) continue;
    const source = ownEntry(display?.sources ?? {}, name) ?? { source: 'cache' as const, checked_at: result.metadata_checked_at ?? null };
    const prior = ownEntry(sources, name);
    if (source.checked_at != null && prior?.checked_at != null && source.checked_at < prior.checked_at) continue;
    Object.defineProperty(metadata, name, { value: { ...meta, api_node: ownEntry(result.node_metadata ?? {}, name)?.api_node ?? meta.api_node ?? null }, enumerable: true, configurable: true, writable: true });
    Object.defineProperty(sources, name, { value: source, enumerable: true, configurable: true, writable: true });
  }
  if (cache.size >= 64) {
    const oldest = cache.keys().next().value!;
    cache.delete(oldest); clearTimeout(expiryTimers.get(oldest)); expiryTimers.delete(oldest);
  }
  const cacheKey = key(content);
  const candidates = result.candidates === undefined ? previous?.candidates ?? [] : [...(previous?.candidates ?? []).filter(candidate => accepted && !accepted.has(candidate.class_type)),
    ...(result.candidates ?? []).filter(candidate => !accepted || accepted.has(candidate.class_type))];
  cache.set(cacheKey, { scope: display?.scope ?? previous?.scope ?? '', metadata, sources, candidates });
  clearTimeout(expiryTimers.get(cacheKey)); expiryTimers.delete(cacheKey);
  const expiry = Math.min(...Object.values(sources).filter(source => source.source === 'cache' && source.checked_at).map(source => (source.checked_at! + 300) * 1000).filter(expiry => expiry > Date.now()));
  if (Number.isFinite(expiry)) expiryTimers.set(cacheKey, setTimeout(() => { expiryTimers.delete(cacheKey); revision++; listeners.forEach(listener => listener()); }, expiry - Date.now() + 1));
  revision++; listeners.forEach(listener => listener());
}

export function comfyDisplayNotice(content: string, classType?: string): string {
  const display = comfyDisplayFor(content);
  const sources = Object.entries(display?.sources ?? {}).filter(([name]) => !classType || name === classType).map(([, source]) => source);
  const stale = sources.filter(source => source.source === 'memory' || !source.checked_at || Date.now() / 1000 - source.checked_at >= 300);
  if (!stale.length) return '';
  const checked = Math.min(...stale.flatMap(source => source.checked_at ? [source.checked_at] : []));
  return `${t('이전 노드 정보')} · ${t('확인 시각')} ${Number.isFinite(checked) ? new Date(checked * 1000).toLocaleString() : t('알 수 없음')} · ${t('실행 전 다시 확인')}`;
}

export function comfyDisplayChoices(content: string, values: Record<string, string | number | boolean> = {}) {
  const display = comfyDisplayFor(content), choices = new Map<string, (string | number)[]>();
  const metadata = comfyDisplayMetadataFor(content);
  for (const candidate of display?.candidates ?? []) if (candidate.choices?.length) choices.set(`${candidate.node_id}|${candidate.field}`, candidate.choices);
  for (const node of parseComfyWorkflow(content).nodes) {
    const effective = { ...Object.fromEntries(node.inputs.map(input => [input.field, input.value])),
      ...Object.fromEntries(Object.entries(values).filter(([key]) => key.startsWith(node.id + '|')).map(([key, value]) => [key.slice(node.id.length + 1), value])) };
    const active = resolveComfyInputs(ownEntry(metadata, node.classType), effective).active;
    for (const [field, definition] of active) {
      const options = definition.options?.map(option => option.key) ?? definition.choices;
      if (options?.length && !definition.upload) choices.set(`${node.id}|${field}`, options);
    }
  }
  return choices;
}
