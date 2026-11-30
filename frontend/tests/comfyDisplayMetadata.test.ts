// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { comfyApi, ensureComfyRunMetadata, type ComfyParseResult } from '../src/lib/comfyApi';
import { cacheComfyDisplayMetadata, markComfyDisplayMemory, comfyDisplayFor, comfyDisplayMetadataFor, comfyDisplayNotice, comfyDisplayNoticeText, comfyMetadataMessage } from '../src/lib/comfyDisplayMetadata';
import { cacheComfyMetadata, comfyMetadataFor, invalidateComfyMetadata, publicComfyConfig, type ComfyMetadata } from '../src/lib/comfyWorkflow';
import { comfyMultimodalCandidates } from '../src/lib/sceneEdges';
import { dynamicFixture } from './comfyDynamicFixture';
import { getAccountScope, setAccountScope } from '../src/lib/accountScope';
import { getLang, setLang } from '../src/lib/i18n';

const content = '{"1":{"class_type":"Node","inputs":{"sampling":"kept"}}}';
const metadata: ComfyMetadata = { Node: { input_definitions: [{ field: 'sampling', type: 'COMBO', required: true, forceInput: false, widget: true, choices: ['a', 'b'] }], input_types: { sampling: 'COMBO' }, outputs: [{ index: 0, type: 'IMAGE', name: 'picture' }], api_node: null } };
const parsed = (node_metadata: ComfyMetadata): ComfyParseResult => ({ node_metadata, node_count: 1, candidates: [],
  slots: { node_count: 1, image_slots: [], video_slots: [], unknown_video_like: [], params: [] } });
afterEach(() => { invalidateComfyMetadata(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

it('review 2 parse failure clears only newly remembered reasons and preserves metadata and timestamp', () => {
  cacheComfyDisplayMetadata(content, { node_metadata: metadata, metadata_checked_at: 123,
    metadata_status: { reason: 'cloud_error', target: 'cloud' } });
  cacheComfyDisplayMetadata(content, { node_metadata: metadata, display_metadata: { scope: '', metadata: { Remembered: metadata.Node },
    sources: { Remembered: { source: 'memory', checked_at: 100 } } }, metadata_status: { reason: 'team_key_none', target: 'cloud' } });
  const before = comfyDisplayFor(content)!;
  markComfyDisplayMemory(content, before);
  const after = comfyDisplayFor(content)!;
  expect(after.metadata).toBe(before.metadata);
  expect(after.statuses.Remembered).toBe(before.statuses.Remembered);
  expect(after.sources.Node).toEqual({ source: 'memory', checked_at: 123 });
  expect(comfyDisplayNotice(content, 'Node')?.reason).toBeUndefined();
  cacheComfyDisplayMetadata(content, { node_metadata: { ...metadata, Remembered: metadata.Node }, metadata_checked_at: 456 });
  const refreshed = comfyDisplayFor(content);
  markComfyDisplayMemory(content, before);
  expect(comfyDisplayFor(content)).toBe(refreshed); expect(comfyDisplayNotice(content)).toBeNull();
  invalidateComfyMetadata();
  markComfyDisplayMemory(content, refreshed);
  expect(comfyDisplayFor(content)).toBeUndefined();
});

it('L1 an ok response followed by parse failure leaves no reason fragment in the memory tooltip', () => {
  cacheComfyDisplayMetadata(content, { node_metadata: metadata, metadata_checked_at: 123,
    metadata_status: { reason: 'ok', target: 'cloud' } });
  markComfyDisplayMemory(content, comfyDisplayFor(content));
  const notice = comfyDisplayNotice(content);
  expect(notice).toEqual({ checkedAt: 123, reason: undefined });
  expect(comfyDisplayNoticeText(notice).split(' · ')).toEqual([
    '노드 정보를 새로 받지 못함', expect.stringContaining('에 받은 정보로 보여 줍니다'), '↻ 를 누르면 다시 받습니다',
  ]);
});

it('L2 metadata messages preserve literal dollar patterns in host names', () => {
  const message = comfyMetadataMessage({ reason: 'local_error', target: 'local', address: 'host$&:8188' });
  expect(message.short).toBe('이 PC 의 ComfyUI(host$&:8188) 오류 응답');
  expect(message.long).toContain('이 PC 의 ComfyUI(host$&:8188)가 오류로 응답했습니다');
});

it('review 4 every metadata reason and memory tooltip has readable English, including dynamic addresses and times', () => {
  const previous = getLang();
  try {
    setLang('en');
    for (const reason of ['ok', 'team_key_unreachable', 'team_key_none', 'team_key_undecryptable', 'team_key_off', 'personal_key_missing',
      'cloud_key_rejected', 'cloud_unreachable', 'local_unreachable', 'cloud_error', 'local_error', 'invalid_response', 'error'] as const) {
      for (const address of [undefined, '[::1]:8188']) {
        const status = { reason, target: 'local' as const, address }, message = comfyMetadataMessage(status);
        expect(message.short + message.long).not.toMatch(/[가-힣]/);
        expect(message.short + message.long).not.toContain('{address}');
        const tooltip = comfyDisplayNoticeText({ checkedAt: 123, reason: status });
        expect(tooltip).not.toMatch(/[가-힣]/); expect(tooltip).not.toContain('{time}');
      }
    }
    expect(comfyMetadataMessage({ reason: 'local_unreachable', target: 'local', address: '[::1]:8188' }).short).toBe('Local ComfyUI([::1]:8188) unreachable');
    expect(comfyMetadataMessage({ reason: 'local_unreachable', target: 'local' }).short).toBe('Local ComfyUI unreachable');
    expect(comfyDisplayNoticeText({ checkedAt: null }, true)).toBe('Could not refresh node info · Showing previously received details · Reopen this view to refresh');
  } finally { setLang(previous); }
});

it.each([1, null, Date.now() / 1000])('A6 cache age or missing observation alone never creates a notice (%s)', checked_at => {
  const timer = vi.spyOn(globalThis, 'setTimeout');
  cacheComfyDisplayMetadata(content, { display_metadata: { scope: 'opaque', metadata, sources: { Node: { source: 'cache', checked_at } } } });
  expect(comfyDisplayNotice(content)).toBeNull();
  expect(timer.mock.calls.filter(([, delay]) => (delay ?? 0) > 0)).toEqual([]); // jsdom의 0ms storage 이벤트는 표시 타이머가 아니다.
});

it('A6 memory uses the oldest observation, a short reason and one tooltip formatter', () => {
  vi.spyOn(Date, 'now').mockReturnValue(new Date(2026, 10, 30, 20).getTime());
  const checked_at = new Date(2026, 10, 29, 18, 40).getTime() / 1000;
  cacheComfyDisplayMetadata(content, { metadata_status: { reason: 'team_key_unreachable', target: 'cloud' },
    display_metadata: { scope: 'opaque', metadata, sources: { Node: { source: 'memory', checked_at } } } });
  const state = comfyDisplayNotice(content);
  expect(state).toMatchObject({ checkedAt: checked_at, reason: { reason: 'team_key_unreachable' } });
  const message = comfyDisplayNoticeText(state);
  expect(message).toContain('11-29 18:40 에 받은 정보로 보여 줍니다');
  expect(message).toContain('서버에 닿지 않음');
  expect(message).toContain('↻ 를 누르면 다시 받습니다');
  expect(comfyDisplayNoticeText(state, true)).toContain('다시 들어오면 다시 받습니다');
  expect(comfyDisplayNoticeText({ checkedAt: null })).toBe('노드 정보를 새로 받지 못함 · 이전에 받은 정보로 보여 줍니다 · ↻ 를 누르면 다시 받습니다');
});

it.each(['cloud_error', 'cloud_unreachable', 'cloud_key_rejected', 'team_key_none', 'team_key_off', 'team_key_undecryptable', 'team_key_unreachable', 'personal_key_missing', 'invalid_response'] as const)('A3 %s never tells a Cloud user to turn on ComfyUI', reason => {
  const message = comfyMetadataMessage({ reason, target: 'cloud' });
  expect(message.short).not.toBe('');
  expect(message.long).toContain('칸 종류·목록·선 색이 빠졌습니다');
  expect(message.long).not.toContain('ComfyUI 를 켠');
});

it('A3 local address is optional as a whole parenthesized fragment; old hubs keep the fallback', () => {
  expect(comfyMetadataMessage({ reason: 'local_unreachable', target: 'local' }).short).toBe('이 PC 의 ComfyUI 에 닿지 않음');
  expect(comfyMetadataMessage({ reason: 'local_error', target: 'local', address: '[::1]:8188' }).long)
    .toBe('이 PC 의 ComfyUI([::1]:8188)가 오류로 응답했습니다 — 칸 종류·목록·선 색이 빠졌습니다 · ComfyUI 화면에서 상태를 확인한 뒤 다시 들어오세요');
  expect(comfyMetadataMessage({ reason: 'cloud_error', target: 'cloud' }).long)
    .toBe('Comfy Cloud 가 오류로 응답했습니다 — 칸 종류·목록·선 색이 빠졌습니다 · 잠시 뒤 다시 들어오세요');
  expect(comfyMetadataMessage({ reason: 'invalid_response', target: 'cloud' }).long)
    .toBe('노드 정보 응답을 읽지 못했습니다 — 칸 종류·목록·선 색이 빠졌습니다 · 잠시 뒤 다시 들어오세요');
  expect(comfyMetadataMessage().long).toContain('ComfyUI 를 켠 뒤');
  expect(comfyMetadataMessage({ reason: 'error', target: 'cloud' })).toEqual(comfyMetadataMessage());
});

it('A6 rejected classes and a late callback cannot overwrite the accepted reason or scope', async () => {
  cacheComfyDisplayMetadata(content, { node_metadata: metadata });
  const replies: ((response: Response) => void)[] = [];
  vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>(resolve => replies.push(resolve))));
  const old = comfyApi.parse(content), fresh = comfyApi.parse(content, [], true);
  const answer = (reason: 'team_key_none' | 'cloud_error', scope: string): ComfyParseResult => ({ ...parsed({}),
    metadata_status: { reason, target: 'cloud' }, display_metadata: { scope, metadata, sources: { Node: { source: 'memory', checked_at: 123 } } } });
  replies[1](new Response(JSON.stringify(answer('team_key_none', 'new')))); await fresh;
  replies[0](new Response(JSON.stringify(answer('cloud_error', 'old'))));
  cacheComfyDisplayMetadata(content, await old);
  expect(comfyDisplayFor(content)?.scope).toBe('new');
  expect(comfyDisplayNotice(content)?.reason?.reason).toBe('team_key_none');
  const message = comfyDisplayNoticeText(comfyDisplayNotice(content));
  vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 409 })));
  await expect(comfyApi.parse(content)).rejects.toThrow();
  expect(comfyDisplayNoticeText(comfyDisplayNotice(content))).toBe(message);
});

it('A6 an aborted previous scope cannot replace the new target reason', async () => {
  let reply!: (response: Response) => void;
  vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>(resolve => { reply = resolve; })));
  const pending = comfyApi.parse(content), rejected = expect(pending).rejects.toMatchObject({ name: 'AbortError' });
  invalidateComfyMetadata();
  cacheComfyDisplayMetadata(content, { metadata_status: { reason: 'local_unreachable', target: 'local', address: 'new.invalid:8188' },
    display_metadata: { scope: 'new', metadata, sources: { Node: { source: 'memory', checked_at: null } } } });
  reply(new Response(JSON.stringify({ ...parsed({}), metadata_status: { reason: 'team_key_none', target: 'cloud' } })));
  await rejected;
  expect(comfyDisplayNoticeText(comfyDisplayNotice(content))).toContain('new.invalid:8188');
  expect(comfyDisplayNoticeText(comfyDisplayNotice(content))).not.toContain('팀 키');
});

it('A6 today uses HH:mm and unknown reasons add no fragment', () => {
  vi.spyOn(Date, 'now').mockReturnValue(new Date(2026, 10, 30, 20).getTime());
  expect(comfyDisplayNoticeText({ checkedAt: new Date(2026, 10, 30, 18, 40).getTime() / 1000 }))
    .toBe('노드 정보를 새로 받지 못함 · 18:40 에 받은 정보로 보여 줍니다 · ↻ 를 누르면 다시 받습니다');
});

it('H5 review reuses inspection metadata when display memory supplies no classes', () => {
  cacheComfyMetadata(content, metadata);
  cacheComfyDisplayMetadata(content, { node_metadata: metadata });
  expect(comfyDisplayMetadataFor(content)).toBe(metadata);
  cacheComfyDisplayMetadata(content, { node_metadata: metadata });
  expect(comfyDisplayMetadataFor(content)).toBe(metadata);
});

it('H5 review keeps the combined metadata identity when only display sources change', () => {
  cacheComfyDisplayMetadata(content, { node_metadata: metadata });
  const incomplete = { Node: { ...metadata.Node, incomplete: true } };
  cacheComfyMetadata(content, incomplete);
  const combined = comfyDisplayMetadataFor(content);
  cacheComfyDisplayMetadata(content, { node_metadata: incomplete });
  expect(comfyDisplayMetadataFor(content)).toBe(combined);
});

it('memory stays outside validation cache and scope changes hide it', () => {
  cacheComfyDisplayMetadata(content, { display_metadata: { scope: 'opaque', metadata, sources: { Node: { source: 'memory', checked_at: 1234 } } } });
  expect(comfyDisplayFor(content)?.metadata).toEqual(metadata);
  expect(comfyMetadataFor(content)).toBeUndefined();
  expect(comfyDisplayNoticeText(comfyDisplayNotice(content))).toContain('노드 정보를 새로 받지 못함');
  expect(comfyDisplayNoticeText(comfyDisplayNotice(content))).toContain('↻ 를 누르면 다시 받습니다');
  invalidateComfyMetadata();
  expect(comfyDisplayFor(content)).toBeUndefined();
});

it('H5 returning to the same account reuses only that account display cache', () => {
  const previous = getAccountScope();
  try {
    setAccountScope('h5-account-a');
    cacheComfyDisplayMetadata(content, { node_metadata: metadata });
    const remembered = comfyDisplayFor(content);
    setAccountScope('h5-account-b');
    expect(comfyDisplayFor(content)).toBeUndefined();
    setAccountScope('h5-account-a');
    expect(comfyDisplayFor(content)).toBe(remembered);
    expect(comfyMetadataFor(content)).toBeUndefined();
  } finally { setAccountScope(previous); }
});

it('a changed opaque credential scope cannot inherit the previous scope classes', () => {
  cacheComfyDisplayMetadata(content, { display_metadata: { scope: 'old-key', metadata, sources: { Node: { source: 'memory', checked_at: 1 } } } });
  cacheComfyDisplayMetadata(content, { display_metadata: { scope: 'new-key', metadata: {}, sources: {} } });
  expect(comfyDisplayFor(content)?.metadata).toEqual({});
});

it('late parse cannot overwrite forced refresh in either cache', async () => {
  const replies: ((response: Response) => void)[] = [];
  vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>(resolve => replies.push(resolve))));
  const first = comfyApi.parse(content);
  const refresh = comfyApi.parse(content, [], true);
  const answer = (name: string) => new Response(JSON.stringify({ candidates: [], node_count: 1,
    node_metadata: { ...metadata, Node: { ...metadata.Node, outputs: [{ index: 0, name, type: 'IMAGE' }] } },
    display_metadata: { scope: 'opaque', metadata: { ...metadata, Node: { ...metadata.Node, outputs: [{ index: 0, name, type: 'IMAGE' }] } }, sources: { Node: { source: 'cache', checked_at: Date.now() / 1000 } } },
  }), { headers: { 'Content-Type': 'application/json' } });
  replies[1](answer('new')); await refresh;
  replies[0](answer('old'));
  // H5 P3: callers receive their own response; cache selection is separate.
  expect((await first).node_metadata?.Node.outputs[0].name).toBe('old');
  expect(comfyMetadataFor(content)?.Node.outputs[0].name).toBe('new');
  expect(comfyDisplayFor(content)?.metadata.Node.outputs[0].name).toBe('new');
  const body = JSON.parse((fetch as ReturnType<typeof vi.fn>).mock.calls[1][1].body);
  expect(body.force_refresh).toBe(true);
});

it.each([[false, false], [false, true], [true, false], [true, true]])('H5 observation wins regardless of forced start and completion order (%s, %s)', async (forceFirst, freshFirst) => {
  const replies: ((response: Response) => void)[] = [];
  vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>(resolve => replies.push(resolve))));
  const first = comfyApi.parse(content, [], forceFirst), second = comfyApi.parse(content, [], !forceFirst);
  const fresh = { ...parsed(metadata), metadata_checked_at: 200 };
  const stale = { ...parsed({ Node: { ...metadata.Node, outputs: [{ index: 0, name: 'old', type: 'IMAGE' }] } }), metadata_checked_at: 100 };
  if (freshFirst) { replies[0](new Response(JSON.stringify(fresh))); await first; }
  replies[1](new Response(JSON.stringify(stale))); await second;
  if (!freshFirst) replies[0](new Response(JSON.stringify(fresh)));
  expect(await first).toEqual(fresh);
  expect(comfyMetadataFor(content)).toEqual(metadata);
  expect(comfyDisplayFor(content)?.metadata.Node.outputs[0].name).toBe('picture');
  cacheComfyDisplayMetadata(content, await second);
  expect(comfyDisplayFor(content)?.metadata.Node.outputs[0].name).toBe('picture');
});

it('H5 forced failure cannot borrow a successful inspection cache', async () => {
  cacheComfyMetadata(content, { Node: { ...metadata.Node, incomplete: true } });
  const parse = vi.fn(async () => { cacheComfyMetadata(content, metadata); return parsed({}); });
  await expect(ensureComfyRunMetadata(content, () => true, parse)).rejects.toThrow('현재 노드 정보를 확인하지 못했습니다');
});

it('H5 class observations merge partially overlapping responses without reversing freshness', async () => {
  const replies: ((response: Response) => void)[] = [];
  vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>(resolve => replies.push(resolve))));
  const first = comfyApi.parse(content), second = comfyApi.parse(content, [], true);
  replies[1](new Response(JSON.stringify({ ...parsed(metadata), metadata_checked_at: 200 }))); await second;
  replies[0](new Response(JSON.stringify({ ...parsed({ Node: { ...metadata.Node, outputs: [] }, Other: metadata.Node }), metadata_checked_at: 100 }))); await first;
  expect(comfyMetadataFor(content)).toEqual({ ...metadata, Other: metadata.Node });
  expect(comfyDisplayFor(content)?.metadata.Node.outputs[0].name).toBe('picture');
  expect(comfyDisplayFor(content)?.metadata.Other).toEqual(metadata.Node);
});

it.each([false, true])('H5 a forced compatibility response wins without timestamps, forced finishes first=%s', async forcedFirst => {
  const replies: ((response: Response) => void)[] = [];
  vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>(resolve => replies.push(resolve))));
  const forced = comfyApi.parse(content, [], true), ordinary = comfyApi.parse(content);
  if (forcedFirst) { replies[0](new Response(JSON.stringify(parsed(metadata)))); await forced; }
  replies[1](new Response(JSON.stringify(parsed({ Node: { ...metadata.Node, incomplete: true } })))); await ordinary;
  if (!forcedFirst) replies[0](new Response(JSON.stringify(parsed(metadata))));
  await forced;
  expect(comfyMetadataFor(content)).toEqual(metadata);
});

it('H5 equal observation times use request sequence, even when the earlier caller forced refresh', async () => {
  const replies: ((response: Response) => void)[] = [];
  vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>(resolve => replies.push(resolve))));
  const forced = comfyApi.parse(content, [], true), ordinary = comfyApi.parse(content);
  replies[1](new Response(JSON.stringify({ ...parsed(metadata), metadata_checked_at: 200 }))); await ordinary;
  replies[0](new Response(JSON.stringify({ ...parsed({ Node: { ...metadata.Node, outputs: [] } }), metadata_checked_at: 200 })));
  expect((await forced).node_metadata?.Node.outputs).toEqual([]);
  expect(comfyMetadataFor(content)).toEqual(metadata);
});

it('H5 a failed refresh cannot erase the last observation clock before an older cache reply', async () => {
  let answer: ComfyParseResult = { ...parsed(metadata), metadata_checked_at: 200 };
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(answer))));
  await comfyApi.parse(content);
  answer = { ...parsed({}), metadata_checked_at: null };
  await comfyApi.parse(content, [], true);
  expect(comfyMetadataFor(content)).toEqual({});
  answer = { ...parsed({ Node: { ...metadata.Node, outputs: [] } }), metadata_checked_at: 100 };
  await comfyApi.parse(content);
  expect(comfyMetadataFor(content)).toEqual({});
  expect(comfyDisplayFor(content)?.metadata.Node.outputs[0].name).toBe('picture');
});

it('a failed current query keeps the memory mark even when the last cache observation was old', () => {
  cacheComfyMetadata(content, metadata);
  expect(comfyMetadataFor(content)).toEqual(metadata); // H4 does not expire inspection evidence; only display age is labelled.
  cacheComfyDisplayMetadata(content, { display_metadata: { scope: 'opaque', metadata, sources: { Node: { source: 'cache', checked_at: 1 } } } });
  cacheComfyDisplayMetadata(content, { node_metadata: { Node: { ...metadata.Node, incomplete: true } } });
  expect(comfyDisplayFor(content)?.metadata.Node.outputs[0].name).toBe('picture');
  expect(comfyDisplayNoticeText(comfyDisplayNotice(content))).toContain('노드 정보를 새로 받지 못함');
});

it('inspection roles and upload redaction survive 301 seconds without a refresh', () => {
  const f = dynamicFixture();
  const content = '{"9":{"class_type":"CustomUpload","inputs":{"file":"PRIVATE_UPLOAD.png"}}}';
  const current: ComfyMetadata = { CustomUpload: { api_node: false, input_types: { file: 'COMBO' }, outputs: [],
    input_definitions: [{ field: 'file', type: 'COMBO', upload: true, widget: true, forceInput: false, required: true }] } };
  cacheComfyMetadata(content, current);
  const cfg = f.card.comfyCfg!;
  const candidates = comfyMultimodalCandidates(cfg), safe = publicComfyConfig({ content });
  expect(candidates.some(item => item.key === '7|model.reference_images')).toBe(true);
  expect(JSON.stringify(safe)).not.toContain('PRIVATE_UPLOAD');
  vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 301000);
  expect(comfyMetadataFor(content)).toBe(current);
  expect(comfyMultimodalCandidates(cfg)).toEqual(candidates);
  expect(publicComfyConfig({ content })).toEqual(safe);
  const parse = vi.fn();
  expect(ensureComfyRunMetadata(content, () => true, parse)).toBeUndefined();
  expect(parse).not.toHaveBeenCalled();
});

it('concurrent execution refresh callers share one request and check their own current scope', async () => {
  cacheComfyMetadata(content, { Node: { ...metadata.Node, incomplete: true } });
  let finish!: (value: ComfyParseResult) => void;
  const parse = vi.fn(() => new Promise<ComfyParseResult>(resolve => { finish = resolve; }));
  const first = ensureComfyRunMetadata(content, () => true, parse);
  const second = ensureComfyRunMetadata(content, () => false, parse);
  const stopped = expect(second).rejects.toMatchObject({ name: 'AbortError' });
  expect(parse).toHaveBeenCalledExactlyOnceWith(content, [], true);
  cacheComfyMetadata(content, metadata); finish(parsed(metadata));
  await first; await stopped;
});

it('a delayed UI callback cannot reapply a response already consumed by the API', () => {
  const old = { node_metadata: metadata };
  cacheComfyDisplayMetadata(content, old);
  cacheComfyDisplayMetadata(content, { node_metadata: { Node: { ...metadata.Node, outputs: [{ index: 0, name: 'new', type: 'IMAGE' }] } } });
  cacheComfyDisplayMetadata(content, old);
  expect(comfyDisplayFor(content)?.metadata.Node.outputs[0].name).toBe('new');
});

it('a failed newer request does not discard an older successful query', async () => {
  const replies: { resolve: (response: Response) => void; reject: (error: Error) => void }[] = [];
  vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>((resolve, reject) => replies.push({ resolve, reject }))));
  const first = comfyApi.parse(content);
  const newer = comfyApi.parse(content, [], true);
  const failed = expect(newer).rejects.toThrow();
  replies[1].reject(new Error('synthetic offline')); await failed;
  replies[0].resolve(new Response(JSON.stringify(parsed(metadata)), { headers: { 'Content-Type': 'application/json' } }));
  await first;
  expect(comfyMetadataFor(content)).toEqual(metadata);
});

it('execution rechecks once and fails closed instead of validating with memory', async () => {
  cacheComfyDisplayMetadata(content, { display_metadata: { scope: 'opaque', metadata, sources: { Node: { source: 'memory', checked_at: 1234 } } } });
  let result = parsed({ Node: { ...metadata.Node, incomplete: true } });
  const parse = vi.fn(async () => { cacheComfyMetadata(content, result.node_metadata!); return result; });
  await expect(ensureComfyRunMetadata(content, () => true, parse)).rejects.toThrow('현재 노드 정보를 확인하지 못했습니다');
  expect(parse).toHaveBeenCalledExactlyOnceWith(content, [], true);
  result = parsed(metadata);
  await ensureComfyRunMetadata(content, () => true, parse);
  expect(comfyMetadataFor(content)).toEqual(metadata);
});

it('execution keeps a current inspection cache without requiring definitions for every upstream node', () => {
  const content = '{"1":{"class_type":"Node","inputs":{"sampling":["2",0]}},"2":{"class_type":"Upstream","inputs":{}}}';
  cacheComfyMetadata(content, { Node: { input_types: { sampling: 'STRING' }, outputs: [], api_node: false } });
  const parse = vi.fn();
  expect(ensureComfyRunMetadata(content, () => true, parse)).toBeUndefined();
  expect(parse).not.toHaveBeenCalled();
});

it('execution discards a refreshed response after the scope has changed', async () => {
  const parse = vi.fn(async () => { invalidateComfyMetadata(); return parsed(metadata); });
  await expect(ensureComfyRunMetadata(content, () => true, parse)).rejects.toMatchObject({ name: 'AbortError' });
  expect(comfyMetadataFor(content)).toBeUndefined();
});

it('a parse response after a scope change still aborts without applying metadata', async () => {
  let finish!: (response: Response) => void;
  vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>(resolve => { finish = resolve; })));
  const request = comfyApi.parse(content);
  invalidateComfyMetadata();
  finish(new Response(JSON.stringify(parsed(metadata)), { headers: { 'Content-Type': 'application/json' } }));
  await expect(request).rejects.toMatchObject({ name: 'AbortError' });
  expect(comfyMetadataFor(content)).toBeUndefined();
  expect(comfyDisplayFor(content)).toBeUndefined();
});
