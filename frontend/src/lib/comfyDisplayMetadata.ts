import type { ComfyMetadataStatus, ComfyParamCandidate, ComfyParseResult } from './comfyApi';
import { comfyMetadataFor, comfyMetadataScope, parseComfyWorkflow, resolveComfyInputs, type ComfyMetadata, type ComfyNodeMetadata } from './comfyWorkflow';
import { getLang, t } from './i18n';
import { ownEntry } from './ownEntry';

export interface ComfyDisplayMetadata {
  scope: string;
  metadata: Record<string, Omit<ComfyNodeMetadata, 'api_node'> & { api_node?: boolean | null }>;
  sources: Record<string, { source: 'memory' | 'cache'; checked_at: number | null }>;
}
// Browser memory only. The hub owns persistence; scene/Undo/Export never see this map.
const cache = new Map<string, ComfyDisplayMetadata & { metadata: ComfyMetadata; candidates: ComfyParamCandidate[]; statuses: Record<string, ComfyMetadataStatus | undefined> }>();
const appliedResults = new WeakSet<object>();
const selections = new WeakMap<ComfyMetadata, { remembered: ComfyMetadata; metadata: ComfyMetadata }>();
const emptyMetadata: ComfyMetadata = {};
const listeners = new Set<() => void>();
let revision = 0;
const key = (content: string) => JSON.stringify([comfyMetadataScope(), content]);
export const subscribeComfyDisplay = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };
export const comfyDisplayRevision = () => revision;
export const comfyDisplayFor = (content = '') => cache.get(key(content));

export function markComfyDisplayMemory(content: string, expected: ReturnType<typeof comfyDisplayFor>) {
  const cached = comfyDisplayFor(content);
  if (!cached || cached !== expected || !Object.values(cached.sources).some(source => source.source === 'cache')) return;
  const sources = Object.fromEntries(Object.entries(cached.sources).map(([name, source]) => [name, { ...source, source: 'memory' as const }]));
  const statuses = Object.fromEntries(Object.entries(cached.statuses).map(([name, status]) => [name, ownEntry(cached.sources, name)?.source === 'cache' ? undefined : status]));
  cache.set(key(content), { ...cached, sources, statuses });
  revision++; listeners.forEach(listener => listener());
}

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

export function cacheComfyDisplayMetadata(content: string, result: Pick<ComfyParseResult, 'node_metadata' | 'display_metadata' | 'metadata_checked_at' | 'metadata_status'> & { candidates?: ComfyParamCandidate[] }, accepted?: ReadonlySet<string>) {
  if (appliedResults.has(result)) return; // API 뒤의 화면 콜백이 이미 반영한 옛 응답을 다시 쓰지 않는다.
  appliedResults.add(result);
  if (accepted && !accepted.size) return;
  const display = result.display_metadata;
  const cached = comfyDisplayFor(content);
  const previous = display?.scope && cached?.scope && display.scope !== cached.scope ? undefined : cached;
  const metadata = { ...previous?.metadata }, sources = { ...previous?.sources }, statuses = { ...previous?.statuses };
  for (const name of Object.keys(sources)) if ((!accepted || accepted.has(name)) && (!ownEntry(result.node_metadata ?? {}, name) || ownEntry(result.node_metadata ?? {}, name)?.incomplete)) {
    sources[name] = { ...sources[name], source: 'memory' };
    statuses[name] = result.metadata_status;
  }
  for (const [name, meta] of Object.entries(display?.metadata ?? result.node_metadata ?? {})) {
    if (meta.incomplete || accepted && !accepted.has(name)) continue;
    const source = ownEntry(display?.sources ?? {}, name) ?? { source: 'cache' as const, checked_at: result.metadata_checked_at ?? null };
    const prior = ownEntry(sources, name);
    if (source.checked_at != null && prior?.checked_at != null && source.checked_at < prior.checked_at) continue;
    Object.defineProperty(metadata, name, { value: { ...meta, api_node: ownEntry(result.node_metadata ?? {}, name)?.api_node ?? meta.api_node ?? null }, enumerable: true, configurable: true, writable: true });
    Object.defineProperty(sources, name, { value: source, enumerable: true, configurable: true, writable: true });
    Object.defineProperty(statuses, name, { value: result.metadata_status, enumerable: true, configurable: true, writable: true });
  }
  if (cache.size >= 64) {
    const oldest = cache.keys().next().value!;
    cache.delete(oldest);
  }
  const cacheKey = key(content);
  const candidates = result.candidates === undefined ? previous?.candidates ?? [] : [...(previous?.candidates ?? []).filter(candidate => accepted && !accepted.has(candidate.class_type)),
    ...(result.candidates ?? []).filter(candidate => !accepted || accepted.has(candidate.class_type))];
  cache.set(cacheKey, { scope: display?.scope ?? previous?.scope ?? '', metadata, sources, candidates, statuses });
  revision++; listeners.forEach(listener => listener());
}

export function comfyDisplayNotice(content: string, classType?: string): { checkedAt: number | null; reason?: ComfyMetadataStatus } | null {
  const display = comfyDisplayFor(content);
  const stale = Object.entries(display?.sources ?? {}).filter(([name, source]) => (!classType || name === classType) && source.source === 'memory');
  if (!stale.length) return null;
  const checked = Math.min(...stale.flatMap(([, source]) => source.checked_at != null ? [source.checked_at] : []));
  const oldest = stale.find(([, source]) => source.checked_at === checked) ?? stale[0];
  return { checkedAt: Number.isFinite(checked) ? checked : null, reason: display?.statuses[oldest[0]] };
}

export function comfyMetadataMessage(status?: ComfyMetadataStatus): { short: string; long: string } {
  const local = '이 PC 의 ComfyUI{address}';
  const missing = ' — 칸 종류·목록·선 색이 빠졌습니다 · ';
  const messages: Partial<Record<ComfyMetadataStatus['reason'], [string, string, string]>> = {
    ok: ['노드 종류 없음', '노드 정보에 이 워크플로의 노드 종류가 없습니다', '워크플로와 설치된 노드를 확인한 뒤 다시 들어오세요'],
    team_key_unreachable: ['서버에 닿지 않음', '서버에 닿지 않아 팀 키를 받지 못했습니다', '서버가 돌아오면 다시 들어오세요'],
    team_key_none: ['서버에 팀 키 없음', '서버에 팀 키가 없습니다', '관리자에게 등록을 요청하거나 설정 › ComfyUI 에서 개인 키를 쓰세요'],
    team_key_undecryptable: ['팀 키를 풀 수 없음', '서버의 팀 키를 풀 수 없습니다', '관리자가 다시 등록해야 합니다'],
    team_key_off: ['로그인·권한 문제', '공유 서버에서 팀 키를 받지 않습니다', '로그인과 접근 권한을 확인하거나 설정 › ComfyUI 에서 개인 키를 쓰세요'],
    personal_key_missing: ['개인 키 없음', '개인 키 없음', '설정 › ComfyUI 에서 키를 넣으세요'],
    cloud_key_rejected: ['Comfy Cloud 가 키를 받지 않음', 'Comfy Cloud 가 지금 키를 받지 않습니다', '설정 › ComfyUI 에서 키를 확인하세요'],
    cloud_unreachable: ['Comfy Cloud 에 닿지 않음', 'Comfy Cloud 에 닿지 않습니다', '잠시 뒤 다시 들어오세요'],
    local_unreachable: [`${local}에 닿지 않음`, `${local}에 닿지 않습니다`, 'ComfyUI 를 켠 뒤 다시 들어오세요'],
    cloud_error: ['Comfy Cloud 오류 응답', 'Comfy Cloud 가 오류로 응답했습니다', '잠시 뒤 다시 들어오세요'],
    local_error: [`${local} 오류 응답`, `${local}가 오류로 응답했습니다`, 'ComfyUI 화면에서 상태를 확인한 뒤 다시 들어오세요'],
    invalid_response: ['노드 정보 응답을 읽지 못함', '노드 정보 응답을 읽지 못했습니다', '잠시 뒤 다시 들어오세요'],
  };
  const message = status && ownEntry(messages, status.reason);
  const address = status?.address ? `(${status.address})` : status?.reason === 'local_unreachable' && getLang() === 'ko' ? ' ' : '';
  return message ? { short: t(message[0]).replace('{address}', () => address), long: t(message[1] + missing + message[2]).replace('{address}', () => address) }
    : { short: '', long: t('ComfyUI 노드 정보를 받지 못해 칸 종류·목록·선 색이 빠졌습니다 · ComfyUI 를 켠 뒤 다시 들어오고, 바깥 카드 칸의 목록은 ↻ 로 다시 받으세요') };
}

export function comfyDisplayNoticeText(state: ReturnType<typeof comfyDisplayNotice>, inside = false): string {
  if (!state) return '';
  const date = state.checkedAt == null ? null : new Date(state.checkedAt * 1000), today = new Date(Date.now());
  const pad = (value: number) => String(value).padStart(2, '0');
  const time = date ? `${date.toDateString() === today.toDateString() ? '' : `${pad(date.getMonth() + 1)}-${pad(date.getDate())} `}${pad(date.getHours())}:${pad(date.getMinutes())}` : '';
  const reason = comfyMetadataMessage(state.reason).short;
  return [t('노드 정보를 새로 받지 못함'), time ? t('{time} 에 받은 정보로 보여 줍니다').replace('{time}', () => time) : t('이전에 받은 정보로 보여 줍니다'), reason,
    t(inside ? '다시 들어오면 다시 받습니다' : '↻ 를 누르면 다시 받습니다')].filter(Boolean).join(' · ');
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
