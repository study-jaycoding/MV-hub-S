// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { comfyApi, ensureComfyRunMetadata, type ComfyParseResult } from '../src/lib/comfyApi';
import { cacheComfyDisplayMetadata, comfyDisplayFor, comfyDisplayNotice } from '../src/lib/comfyDisplayMetadata';
import { cacheComfyMetadata, comfyMetadataFor, invalidateComfyMetadata, type ComfyMetadata } from '../src/lib/comfyWorkflow';

const content = '{"1":{"class_type":"Node","inputs":{"sampling":"kept"}}}';
const metadata: ComfyMetadata = { Node: { input_definitions: [{ field: 'sampling', type: 'COMBO', required: true, forceInput: false, widget: true, choices: ['a', 'b'] }], input_types: { sampling: 'COMBO' }, outputs: [{ index: 0, type: 'IMAGE', name: 'picture' }], api_node: null } };
const parsed = (node_metadata: ComfyMetadata): ComfyParseResult => ({ node_metadata, node_count: 1, candidates: [],
  slots: { node_count: 1, image_slots: [], video_slots: [], unknown_video_like: [], params: [] } });
afterEach(() => { invalidateComfyMetadata(); vi.unstubAllGlobals(); });

it('memory stays outside validation cache and scope changes hide it', () => {
  cacheComfyDisplayMetadata(content, { display_metadata: { scope: 'opaque', metadata, sources: { Node: { source: 'memory', checked_at: 1234 } } } });
  expect(comfyDisplayFor(content)?.metadata).toEqual(metadata);
  expect(comfyMetadataFor(content)).toBeUndefined();
  expect(comfyDisplayNotice(content)).toContain('이전 노드 정보');
  expect(comfyDisplayNotice(content)).toContain('실행 전 다시 확인');
  invalidateComfyMetadata();
  expect(comfyDisplayFor(content)).toBeUndefined();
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
  replies[0](answer('old')); await expect(first).rejects.toMatchObject({ name: 'AbortError' });
  expect(comfyMetadataFor(content)?.Node.outputs[0].name).toBe('new');
  expect(comfyDisplayFor(content)?.metadata.Node.outputs[0].name).toBe('new');
  const body = JSON.parse((fetch as ReturnType<typeof vi.fn>).mock.calls[1][1].body);
  expect(body.force_refresh).toBe(true);
});

it('a failed current query keeps display memory and expired cache is labelled previous', () => {
  cacheComfyMetadata(content, metadata, Date.now() / 1000 - 301);
  expect(comfyMetadataFor(content)).toBeUndefined();
  cacheComfyDisplayMetadata(content, { display_metadata: { scope: 'opaque', metadata, sources: { Node: { source: 'cache', checked_at: 1 } } } });
  cacheComfyDisplayMetadata(content, { node_metadata: { Node: { ...metadata.Node, incomplete: true } } });
  expect(comfyDisplayFor(content)?.metadata.Node.outputs[0].name).toBe('picture');
  expect(comfyDisplayNotice(content)).toContain('이전 노드 정보');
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
