import { captureSubmissionScope, OperationContextChangedError } from "./app/operationContext";
import type { SavedEditState } from "./shared/contracts/editState";
import type { GenerationCreateBody, RegenerateBody, SubmissionCanvasLink } from "./shared/contracts/generation";
import { createGeneration, regenerateGeneration, prepareCreateSubmission, prepareRegenerateSubmission } from "./features/generation/api";
export type { GenerationCreateBody } from "./shared/contracts/generation";
// 타입 안전 API 클라이언트. 모든 호출은 /api 프록시를 통해 로컬 백엔드로.
import type {
  Facets,
  FolderCards,
  GenQuery,
  GenStats,
  Generation,
  History,
  EditHistory,
  HistoryGraph,
  ModelInfo,
  WorkspaceContext,
} from "./types";
import { authApi, authContextRevision } from "./lib/authApi";
import { assetsApi } from "./lib/assetsApi";
import { chunked } from "./lib/batching";
import {
  authFormHeaders,
  getAuthToken,
  HttpError,
  jsonBody,
  jsonFetch,
  setAuthToken,
  throwHttpError,
  isRouteMissing,
} from "./lib/http";
import { t } from "./lib/i18n";
import { isCurrentResolveUsage, readResolveUsage } from "./lib/resolveUsage";
import { timedLibraryRequest } from "./lib/libraryRequestTimeout";
import type { ReviewAction } from "./lib/generationReview";
import { projectApi } from "./lib/projectApi";
import { sharedApi } from "./lib/sharedApi";
import { pathPart } from "./lib/url";
import { normalizeGenerationPromptCompatibility } from "./lib/generationPrompt";
import type { CanvasGenerationLink } from "./lib/canvasGenerationRecovery";
import type { CardHistoryCursor, CardHistoryLink } from "./lib/canvasDetached";
import { getAccountNamespace, getConnectionKey } from "./lib/accountScope";
import type { GenerationLocation, GenerationLocationRequest } from "./lib/resolveLibraryLocation";
import { EXPECT_ACCOUNT_HEADER } from "./lib/hubFeatures";
import type { SceneCard } from "./lib/scenes";

export interface GraphNotesPlace { workspace_id: string; project: string; dir: string; view: "folders" | "files" }
export interface GraphNoteGroup { id: string; name: string; color: string }
export interface GraphNotesData { v: 1; items: SceneCard[]; groups?: GraphNoteGroup[]; members?: Record<string, string> }
export interface GraphNotesRead { data?: GraphNotesData; revision: number | null; restore_generation: string; corrupt?: boolean; over_limit?: boolean }
export interface GraphNotesWrite extends GraphNotesPlace { data: GraphNotesData; base_revision: number | null; restore_generation: string }

export const graphNotesApi = {
  get: (place: GraphNotesPlace, account: string) => jsonFetch<GraphNotesRead>(`/api/assets/graph-notes?${new URLSearchParams({ ...place })}`, {
    headers: { [EXPECT_ACCOUNT_HEADER]: account },
  }),
  put: (body: GraphNotesWrite, account: string, keepalive = false) => jsonFetch<{ revision: number }>("/api/assets/graph-notes", {
    method: "PUT", headers: { [EXPECT_ACCOUNT_HEADER]: account }, body: JSON.stringify(body), keepalive,
  }),
};

export { getAuthToken, jsonFetch, setAuthToken };

let workspaceRequest: { key: string; promise: ReturnType<typeof projectApi.workspaces> } | null = null;
function sharedWorkspaces(): ReturnType<typeof projectApi.workspaces> {
  const key = `${getAccountNamespace()}\0${getConnectionKey()}\0${getAuthToken() ?? ""}`;
  if (workspaceRequest?.key === key) return workspaceRequest.promise;
  const promise = projectApi.workspaces().then((items) => {
    if (!Array.isArray(items)) throw new Error("워크스페이스 목록을 확인할 수 없습니다.");
    return items;
  }).finally(() => {
    if (workspaceRequest?.promise === promise) workspaceRequest = null;
  });
  workspaceRequest = { key, promise };
  return promise;
}

// 편집 공유의 서버 응답 — 확인된 판(revision)·저장된 글자의 hash. 목록 행은 email 없이 열쇠(key)·이름·mine(요청한 나)
export interface EditShareHead { revision: number; data_hash: string; updated_at: string }
export interface EditShareRow extends EditShareHead { key: string; name: string; mine: boolean }
export { connectProgress } from "./lib/progressSocket";

// 무한 스크롤 페이지 크기. 한 페이지가 이 크기 미만이면 마지막 페이지.
export const GEN_PAGE = 200;

// 키셋(seek) 커서 — 직전 페이지 마지막 행의 (sort_ts, id). null 이면 첫 페이지.
// OFFSET 대신 이 커서로 다음 묶음을 받으므로, 몇만 번째 페이지든 서버가 일정 속도로 응답.
export interface GenCursor {
  ts: number;
  id: string;
}

export interface HistoryImportStatus {
  state: "idle" | "running" | "complete" | "failed";
  pages: number;
  received: number;
  inserted: number;
  updated: number;
  unchanged: number;
  skipped: number;
  errors: number;
  message: string;
  started_at: string | null;
  finished_at: string | null;
  // 자동 보충(gap) 확장 필드 — 구백엔드는 안 보내므로 선택 필드로 둔다(순차 배포 호환).
  automatic?: boolean;
  gap_detected_at?: string | null;
  gap_resolved?: boolean;
  gap_auto_started?: boolean;
}

// 모든 필터(기본 + 서버사이드 인스턴트)를 쿼리스트링으로. project_id·컬러·태그·타입까지
// 서버가 거르므로, 클라이언트가 전량 로드해서 거를 필요가 없다(어떤 규모든 일정 성능).
function buildQuery(q: GenQuery, cursor: GenCursor | null = null, limit = GEN_PAGE): string {
  const p = new URLSearchParams();
  p.set("tab", q.tab);
  if (q.worker_id) p.set("worker_id", q.worker_id);
  if (q.share_dir) p.set("share_dir", q.share_dir);
  if (q.local_only) p.set("local_only", "true");
  if (q.creator_uid) p.set("creator_uid", q.creator_uid);
  // 여러 개 = 반복 파라미터(colors·tags 와 같은 전례).
  // ★한 개일 때는 옛 단수 파라미터도 같이 보낸다 — 팀 탭은 이 쿼리스트링이 공유 서버로
  //  그대로 넘어가는데(_proxy.proxy_get), 서버가 옛 버전이면 workspace_ids 를 모른다.
  //  한 개 선택은 그래도 걸리게 한다. 두 개 이상은 허브가 직접 거른다(library.py).
  for (const w of q.workspace_ids || []) p.append("workspace_ids", w);
  if (q.workspace_ids?.length === 1) p.set("workspace_id", q.workspace_ids[0]);
  if (q.workspace_scope) p.set("workspace_scope", q.workspace_scope);
  if (q.project_id) p.set("project_id", q.project_id); // 서버사이드 — 누락 없이 정확
  if (q.folder_path) p.set("folder_path", q.folder_path); // 폴더 접두사 필터
  if (q.search) p.set("search", q.search);
  if (q.include_deleted) p.set("include_deleted", "true");
  if (q.deleted_only) p.set("deleted_only", "true");
  if (q.media_type) p.set("media_type", q.media_type);
  for (const c of q.colors || []) p.append("colors", c);
  for (const t of q.tags || []) p.append("tags", t);
  for (const a of q.auto_tags || []) p.append("auto_tags", a);
  if (q.shared_only) p.set("shared_only", "true");
  if (q.review_filter && q.review_filter !== "resolve") p.set("review_filter", q.review_filter);
  if (q.comment_only) p.set("comment_only", "true");
  if (q.final_only) p.set("final_only", "true");
  p.set("limit", String(limit));
  if (cursor) {
    p.set("cursor_ts", String(cursor.ts));
    p.set("cursor_id", cursor.id);
  }
  return p.toString();
}

function normalizeGeneration(generation: Generation, isCurrent?: () => boolean, team = false): Generation {
  const value = { ...normalizeGenerationPromptCompatibility(generation) };
  delete value._shareSnapshot; // 네트워크/이전 저장본이 만든 클라이언트 표식은 신뢰하지 않는다.
  if (isCurrent) {
    const revision = team && Number.isSafeInteger(value.share_revision) && value.share_revision! >= 0 ? value.share_revision : undefined;
    value._shareSnapshot = { revision, isCurrent };
  }
  return value;
}

function normalizeGenerations(generations: Generation[], isCurrent?: () => boolean, team = false): Generation[] {
  return generations.map(generation => normalizeGeneration(generation, isCurrent, team));
}

let shareReadScope: ReturnType<typeof captureSubmissionScope> | undefined;
function captureShareRead(): () => boolean {
  // 같은 세대의 함수 참조를 유지해 내용이 같은 조회가 화면 전체를 다시 그리지 않게 한다.
  if (!shareReadScope?.isCurrent?.()) shareReadScope = captureSubmissionScope({ scope: "unknown", id: null, name: null });
  return shareReadScope.isCurrent!;
}

function normalizeHistory(history: History, isCurrent: () => boolean): History {
  return {
    ...history,
    ancestors: normalizeGenerations(history.ancestors, isCurrent),
    materials: normalizeGenerations(history.materials, isCurrent),
    target: normalizeGeneration(history.target, isCurrent),
    children: normalizeGenerations(history.children, isCurrent),
    used_by: normalizeGenerations(history.used_by, isCurrent),
    siblings: normalizeGenerations(history.siblings, isCurrent),
  };
}

function normalizeHistoryGraph(graph: HistoryGraph, isCurrent: () => boolean): HistoryGraph {
  return { ...graph, nodes: normalizeGenerations(graph.nodes, isCurrent) };
}

function generationFetch(path: string, init?: RequestInit, retryNoResponse = false, beforeAttempt?: () => void): Promise<Generation> {
  const isCurrent = captureShareRead();
  return jsonFetch<Generation>(path, init, undefined, { retryNoResponse, beforeAttempt }).then(generation => normalizeGeneration(generation, isCurrent));
}

function shareFetch(id: string, action: string, init: RequestInit, generation?: Generation, params = new URLSearchParams()): Promise<Generation> {
  const snapshot = generation?._shareSnapshot;
  const isCurrent = snapshot?.isCurrent ?? captureShareRead();
  if (snapshot?.revision !== undefined) params.set("expected_revision", String(snapshot.revision));
  const query = params.toString();
  return generationFetch(`/api/generations/${pathPart(id)}/${action}${query ? `?${query}` : ""}`, init, false, () => {
    if (!isCurrent()) throw new OperationContextChangedError();
  }).then(result => {
    const revision = result.remote_share_revision;
    if (Number.isSafeInteger(revision) && revision! >= 0) return { ...result, _shareSnapshot: { revision: revision!, isCurrent } };
    return result;
  });
}

function reviewCompatibilityError(resolve = false): Error {
  return new Error(resolve
    ? t("다빈치 필터를 사용하려면 이 PC의 MV Hub를 업데이트하세요.")
    : t("공유 보류 기능을 사용하려면 공유 서버와 이 PC의 MV Hub를 업데이트하세요."));
}

async function reviewFetch(id: string, action: "hold" | "unhold" | "final-review", state?: ReviewAction, generation?: Generation): Promise<Generation> {
  try {
    const result = await shareFetch(id, action, {
      method: "POST", ...(state ? { body: jsonBody({ state }) } : {}),
    }, generation);
    if (typeof result.is_held !== "boolean") throw reviewCompatibilityError();
    return result;
  } catch (error) {
    if (isRouteMissing(error)) throw reviewCompatibilityError();
    throw error;
  }
}

interface GenerationBatchResponse {
  items: Record<string, Generation>;
  materials: Record<string, string[]>;
  missing: string[];
  // allowPartial 로 물었을 때만 — 공유 서버 장애로 확인 못 한 id(삭제가 아니다). 옛 허브 응답엔 없다.
  unavailable?: string[];
  authority?: "local" | "team";
}

export class GenerationAuthorityUnsupportedError extends Error {
  readonly status = 409;
  constructor() { super("출처별 조회를 지원하지 않아 전체 목록을 다시 확인해야 합니다"); }
}

export interface GenerationWorkspaceBatchResponse {
  workspace: { id: string; name: string };
  operation: "assign" | "remove";
  changed: string[];
  unchanged: string[];
  // #+ 가 함께 배정한 프로젝트(대상 워크스페이스의 유일 프로젝트). 구서버 응답엔 없을 수 있음.
  project?: { id: string; name: string } | null;
  updates: { requested_id: string; generation: Generation }[];
  delivery_unverified?: boolean; // 서버에 물어보지 못해 파일 전달을 확인하지 못했다
  missing_files?: number; // 보내야 하는데 이 PC 에 없는 파일 수
}

const GENERATION_BATCH_LIMIT = 500; // 백엔드 /api/generations/batch 계약 상한
const GENERATION_BATCH_CONCURRENCY = 3;

function fetchGenerationBatchPage(
  genIds: string[],
  assertCurrent?: () => void,
  allowPartial = false,
  authority?: "local" | "team",
  signal?: AbortSignal,
): Promise<GenerationBatchResponse> {
  assertCurrent?.();
  const isCurrent = captureShareRead();
  return jsonFetch<GenerationBatchResponse>("/api/generations/batch", {
    method: "POST",
    body: jsonBody({ gen_ids: genIds, ...(allowPartial ? { allow_partial: true } : {}), ...(authority ? { authority } : {}) }),
    signal,
  }).then((batch) => {
    if (authority && batch.authority !== authority) throw new GenerationAuthorityUnsupportedError();
    return {
    ...batch,
    items: Object.fromEntries(
      Object.entries(batch.items).map(([id, generation]) => [
        id,
        normalizeGeneration(generation, isCurrent, authority === "team"),
      ]),
    ),
    };
  });
}

// allowPartial: 캔버스 상태 조회만 켠다 — 서버 장애 때 로컬 결과 + unavailable 로 받는다(다른 소비자는 지금처럼 실패를 받는다).
// signal: 끊을 수 있는 확인(목록 자동 새로고침의 처리 중 카드 확인, 2026-11-07 2-7)만 넘긴다.
async function getGenerationsBatch(
  genIds: string[],
  assertCurrent?: () => void,
  { allowPartial = false, authority, signal }: { allowPartial?: boolean; authority?: "local" | "team"; signal?: AbortSignal } = {},
): Promise<GenerationBatchResponse> {
  const ids = Array.from(new Set(genIds.map((id) => id.trim()).filter(Boolean)));
  if (!ids.length) return { items: {}, materials: {}, missing: [] };
  const chunks: string[][] = [];
  for (let i = 0; i < ids.length; i += GENERATION_BATCH_LIMIT) {
    chunks.push(ids.slice(i, i + GENERATION_BATCH_LIMIT));
  }
  if (chunks.length === 1) return fetchGenerationBatchPage(chunks[0], assertCurrent, allowPartial, authority, signal);

  // 큰 씬도 서버 상한을 넘기지 않되 요청 수만큼 한꺼번에 연결하지 않는다. 한 페이지가 실패하면
  // 나머지 worker가 끝난 뒤 전체를 reject해 호출부가 기존 캐시를 유지하고 다음 tick에 다시 시도한다.
  const pages = new Array<GenerationBatchResponse>(chunks.length);
  let nextPage = 0;
  const worker = async () => {
    while (nextPage < chunks.length) {
      const index = nextPage++;
      pages[index] = await fetchGenerationBatchPage(chunks[index], assertCurrent, allowPartial, authority, signal);
    }
  };
  const workers = Array.from(
    { length: Math.min(GENERATION_BATCH_CONCURRENCY, chunks.length) },
    () => worker(),
  );
  const settled = await Promise.allSettled(workers);
  const failed = settled.find((result): result is PromiseRejectedResult => result.status === "rejected");
  if (failed) throw failed.reason;

  const merged: GenerationBatchResponse = { items: {}, materials: {}, missing: [] };
  for (const page of pages) {
    Object.assign(merged.items, page.items);
    Object.assign(merged.materials, page.materials);
    merged.missing.push(...page.missing);
  }
  // 켠 호출만 응답 모양이 바뀐다 — 다른 소비자의 응답은 지금 그대로.
  if (allowPartial) merged.unavailable = pages.flatMap((page) => page.unavailable ?? []);
  if (authority) merged.authority = authority;
  return merged;
}

function historyFetch(path: string, init?: RequestInit): Promise<History> {
  const isCurrent = captureShareRead();
  return jsonFetch<History>(path, init).then(history => normalizeHistory(history, isCurrent));
}

// 코멘트 스레드 캐시(genId → 코멘트들) — 호버 prefetch + stale-while-revalidate.
// 패널을 열면 캐시를 즉시 그린다. 방금 끝난 호버만 한 번 재사용하고 나머지는 다시 읽는다.
// ★상한 LRU — 긴 세션에서 카드 수천 개 호버 시 무한 적재 방지. Map 삽입순서로 오래된 것부터 제거.
const GEN_COMMENTS_CACHE_MAX = 500;
const COMMENT_HOVER_TTL_MS = 1000;
type Comments = import("./types").GenComment[];
type CachedComments = { comments: Comments; current: () => boolean; hoverAt?: number };
const genCommentsCache = new Map<string, CachedComments>();
const latestCommentRead = new Map<string, { current: () => boolean; promise: Promise<Comments>; hover: boolean }>();
function genCommentsCacheKey(genId: string): string {
  return JSON.stringify([getAccountNamespace(), getConnectionKey(), authContextRevision(), genId]);
}
function putGenComments(key: string, entry: CachedComments) {
  genCommentsCache.delete(key); // 최신 접근을 맨 뒤로(recency)
  genCommentsCache.set(key, entry);
  if (genCommentsCache.size > GEN_COMMENTS_CACHE_MAX) {
    const oldest = genCommentsCache.keys().next().value;
    if (oldest !== undefined) genCommentsCache.delete(oldest);
  }
}

function readGenComments(genId: string, mode: "hover" | "open" | "refresh"): Promise<Comments> {
  const key = genCommentsCacheKey(genId);
  const current = captureShareRead();
  const cached = genCommentsCache.get(key);
  if (cached?.current === current && cached.hoverAt !== undefined) {
    const age = Date.now() - cached.hoverAt;
    delete cached.hoverAt;
    if (mode === "open" && age >= 0 && age < COMMENT_HOVER_TTL_MS) return Promise.resolve(cached.comments);
  }
  const pending = latestCommentRead.get(key);
  if (mode !== "refresh" && pending?.current === current) {
    if (mode === "open") pending.hover = false;
    return pending.promise;
  }
  const promise = jsonFetch<Comments>(`/api/generations/${pathPart(genId)}/comments`).then(comments => {
    if (!current() || latestCommentRead.get(key) !== read || key !== genCommentsCacheKey(genId)) {
      throw new OperationContextChangedError();
    }
    putGenComments(key, { comments, current, hoverAt: read.hover ? Date.now() : undefined });
    return comments;
  }).finally(() => {
    if (latestCommentRead.get(key) === read) latestCommentRead.delete(key);
  });
  const read = { current, promise, hover: mode === "hover" };
  latestCommentRead.set(key, read);
  return promise;
}

export class MergeTimingUnsupportedError extends Error {
  constructor() {
    super(t("편집한 길이로 저장하려면 MV Hub를 업데이트해 주세요"));
    this.name = "MergeTimingUnsupportedError";
  }
}

// 공유 요청과 각 호출자의 대기 시간을 분리한다. 본문 읽기가 취소 신호에 반응하지 않아도 대기를 끝낸다.
function waitForStats<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    if (signal.aborted) abort();
    else signal.addEventListener("abort", abort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}

// 벨과 목록 메타가 같은 창에서 조회를 공유한다. 변경 전에 시작한 응답은 새 요청을 대신할 수 없다.
let statsRevision = 0;
let statsRead: { current: () => boolean; revision: number; promise: Promise<GenStats>; completed?: number } | undefined;
async function generationStats(signal?: AbortSignal): Promise<GenStats> {
  signal?.throwIfAborted();
  const current = captureShareRead();
  const existing = statsRead;
  if (existing?.current === current) {
    const age = existing.completed === undefined ? 0 : Date.now() - existing.completed;
    if (existing.revision === statsRevision && age >= 0 && age < 10_000) return waitForStats(existing.promise, signal);
    if (existing.completed === undefined) {
      // 동시 변경 여러 건도 선행 요청이 끝난 뒤 첫 호출만 새 HTTP를 시작한다.
      await waitForStats(existing.promise.catch(() => {}), signal);
      if (!current()) throw new OperationContextChangedError();
      return generationStats(signal);
    }
  }
  const revision = statsRevision;
  const promise: Promise<GenStats> = timedLibraryRequest(timeout =>
    waitForStats(jsonFetch<GenStats>("/api/generations-stats", { signal: timeout }), timeout),
  ).then(stats => {
    if (!current() || revision !== statsRevision) throw new OperationContextChangedError();
    if (statsRead?.promise === promise) statsRead.completed = Date.now();
    return stats;
  }).catch(error => {
    if (statsRead?.promise === promise) statsRead = undefined;
    throw error;
  });
  statsRead = { current, revision, promise };
  return waitForStats(promise, signal);
}

export const api = {
  // signal — 제한 시간이 지나면 실제로 요청을 끊는다(목록 줄이 끝없이 막히지 않게 — Jay 결정 15A).
  locateGenerations: (request: GenerationLocationRequest, signal?: AbortSignal) => {
    const isCurrent = captureShareRead();
    return jsonFetch<GenerationLocation>("/api/generations/locate", {
      method: "POST", body: jsonBody(request), signal,
    }).then((location) => ({ ...location, items: normalizeGenerations(location.items, isCurrent, request.tab === "team") }));
  },
  // 공유 & 리뷰 탭의 폴더 카드 — parent 바로 아래 폴더마다 건수·표지(팀이 정한 대표, 없으면 가장 최근 것).
  //  옛 공유 서버에는 이 경로가 없다(404 "Not Found" — isRouteMissing 으로 가려 묶음 보기를 끈다).
  // signal = 목록과 같은 제한 시간의 실제 취소(lib/useFolderCards) — 걸러 보는 컷 화면의 갱신이 이 응답을 기다린다
  folderCards: (projectId: string, parent: string, workspaceId?: string, signal?: AbortSignal) => {
    const params = new URLSearchParams({ parent });
    if (workspaceId) params.set("workspace_id", workspaceId);
    // 표지는 화면이 쓰는 칸만 온다(types.FolderCover) — 프롬프트가 없으니 목록 행의 프롬프트 호환 처리도 하지 않는다
    return jsonFetch<FolderCards>(`/api/projects/${pathPart(projectId)}/folder-cards?${params.toString()}`, signal ? { signal } : undefined);
  },
  // 그 폴더의 대표를 정한다(팀이 같이 본다). 서버가 '그 폴더 아래에서 내가 볼 수 있는 공유물' 인지 확인한다.
  setFolderCover: (projectId: string, folderPath: string, generationId: string) =>
    jsonFetch<{ folder_path: string; generation_id: string }>(
      `/api/projects/${pathPart(projectId)}/folder-cover`,
      { method: "PUT", body: jsonBody({ folder_path: folderPath, generation_id: generationId }) },
    ),
  // 편집 공유(Jay 2026-10-23 — 서버에 저장 · 다른 편집 보기). 로컬 허브가 화면 계정(expect = getAccountNamespace())을 대조한 뒤 공유 서버로
  //  넘긴다 — 서버에 로그인하지 않았으면 409, 옛 공유 서버는 404 "Not Found"(isRouteMissing). routers/edit_shares.
  //  본문에도 같은 계정을 싣는다 — 공유 서버에 바로 붙은 화면(AUTH on)은 본문 expect_account 로 대조한다(허브는 고정한 계정으로 바꿔 넘긴다).
  saveEditShare: (body: { project_id: string; seq: string; data: string }, expect: string) =>
    jsonFetch<EditShareHead>("/api/edit-shares/save", {
      method: "POST", body: jsonBody({ ...body, expect_account: expect }), headers: { [EXPECT_ACCOUNT_HEADER]: expect },
    }),
  listEditShares: (projectId: string, seq: string, expect: string) =>
    jsonFetch<EditShareRow[]>(`/api/edit-shares?${new URLSearchParams({ project_id: projectId, seq })}`, { headers: { [EXPECT_ACCOUNT_HEADER]: expect } }),
  getEditShare: (projectId: string, seq: string, key: string, expect: string) =>
    jsonFetch<EditShareHead & { data: string | null }>(`/api/edit-shares/doc?${new URLSearchParams({ project_id: projectId, seq, key })}`,
      { headers: { [EXPECT_ACCOUNT_HEADER]: expect } }),
  // 한 페이지(커서 뒤 limit개)만 받아온다. 무한 스크롤이 호출. cursor=null 이면 첫 페이지.
  // 서버가 모든 필터를 거르므로 반환된 페이지가 곧 화면에 그릴 정확한 결과.
  // `lean_params=1` — 목록 응답에서 `params.prompt` 를 빼 달라는 **명시적 요청**(C-1).
  //  같은 값이 `prompt` 필드로 이미 오고, 목록의 26.3%(실측 896KB)가 그 중복이었다.
  //  ★옛 프론트는 이 인자를 안 보내므로 서버가 축약하지 않는다 — 공존 기간에 레시피가 상하지 않는다.
  //  leanPrompt = `lean_prompt=1` — prompt·display_prompt 를 빈 글로 받는다. 프롬프트를 읽지 않는 곳(걸러 보는 컷 카드의 끝까지 받기)만 쓴다
  //  (2026-10-15 42회차 — 500건 한 쪽 12.3MB 의 86% 가 이 두 칸). 옛 서버는 인자를 무시해 원문을 준다.
  listGenerations: async (query: GenQuery, cursor: GenCursor | null = null, limit = GEN_PAGE, opts: {
    leanPrompt?: boolean; signal?: AbortSignal; resolveUsed?: ReadonlySet<string>;
  } = {}) => {
    const isCurrent = captureShareRead();
    const resolve = query.review_filter === "resolve";
    const used = resolve ? opts.resolveUsed ?? await readResolveUsage(query.tab === "team") : undefined;
    if (used && (!isCurrentResolveUsage(used) || !isCurrent() || opts.signal?.aborted)) throw new OperationContextChangedError();
    return jsonFetch<Generation[]>(
      `/api/generations${resolve ? "/resolve-used" : ""}?${buildQuery(query, cursor, limit)}&lean_params=1${opts.leanPrompt ? "&lean_prompt=1" : ""}`,
      used ? { method: "POST", body: jsonBody({ used: [...used].map(key => JSON.parse(key)) }), signal: opts.signal }
        : opts.signal ? { signal: opts.signal } : undefined,
      query.review_filter ? (response) => {
        if (response.headers.get("X-MVHub-Review-Filter") !== query.review_filter) {
          throw reviewCompatibilityError(resolve);
        }
      } : undefined, { readOnly: resolve },
    ).then((items) => {
      if (query.review_filter && items.some((item) => typeof item.is_held !== "boolean")) {
        throw reviewCompatibilityError(resolve);
      }
      return normalizeGenerations(items, isCurrent, query.tab === "team");
    }).catch(error => {
      if (resolve && error instanceof HttpError && [404, 405].includes(error.status)) throw reviewCompatibilityError(true);
      throw error;
    });
  },

  // 패널 파생값(내 실패 수·미확인 코멘트) — 클라이언트 전량 집계 대체.
  generationStats,
  invalidateGenerationStats: () => { statsRevision++; },

  notificationComments: (limit = 50) =>
    jsonFetch<import("./types").NotificationComment[]>(
      `/api/notifications/comments?limit=${limit}`,
    ),
  markAllNotificationCommentsSeen: () =>
    jsonFetch<{ ok: boolean; seen: number }>("/api/notifications/comments/seen-all", {
      method: "POST",
      body: jsonBody({}),
    }),

  // ── 휴지통(별도 DB) — 지운 것 검색·복원·영구삭제 ────────────────────────
  // 지운 항목 목록(최근 삭제순, prompt·source_name 부분일치). 그리드가 그대로 그림(deleted=true).
  listTrash: (search?: string, offset = 0, limit = GEN_PAGE, signal?: AbortSignal) => {
    const isCurrent = captureShareRead();
    const p = new URLSearchParams();
    if (search) p.set("search", search);
    p.set("limit", String(limit));
    p.set("offset", String(offset));
    return jsonFetch<Generation[]>(`/api/trash?${p.toString()}`, signal ? { signal } : undefined).then(items => normalizeGenerations(items, isCurrent));
  },
  // 휴지통에서 영구 삭제(복원 불가)
  purgeTrashed: (id: string) =>
    jsonFetch<{ purged: boolean }>(`/api/trash/${pathPart(id)}`, { method: "DELETE" }),

  getGeneration: (id: string, init?: RequestInit) =>
    generationFetch(`/api/generations/${pathPart(id)}`, init),

  // 끌어다 놓은 파일의 각인 읽기 — 우리 프로그램을 거쳐 나간 파일이면 어느 생성물인지 알려준다.
  // 각인이 없으면 gen_id=null(외부에서 들어온 파일). 나머지 정보는 이 열쇠로 기존 조회 API 가 가져온다.
  readFileStamp: async (file: File) => {
    const fd = new FormData();
    fd.append("file", file);
    // multipart 라 jsonFetch 미사용(Content-Type 을 브라우저가 boundary 와 함께 정해야 한다).
    const res = await fetch("/api/stamp/read", {
      method: "POST",
      body: fd,
      headers: authFormHeaders(),
    });
    if (!res.ok) await throwHttpError(res, "/api/stamp/read");
    return res.json() as Promise<{
      gen_id: string | null;
      job_id: string | null;
      hub: string | null;
    }>;
  },

  // 캔버스 카드용 일괄 조회 — 생성물 상태와 직접 레퍼런스 부모를 한 요청으로 받는다.
  getGenerationsBatch,

  editState: (id: string) =>
    jsonFetch<{ parent_gen_id: string; state: SavedEditState }>(`/api/generations/${pathPart(id)}/edit-state`, { cache: "no-store" }),

  editHistory: async (id: string): Promise<EditHistory> => {
    const isCurrent = captureShareRead();
    const history = await jsonFetch<EditHistory>(`/api/generations/${pathPart(id)}/edit-history`);
    return { ...history, versions: history.versions.map(g => normalizeGeneration(g, isCurrent)) };
  },
  // 한 결과물의 가계(재료⬆/파생⬇/사용처/형제) — 레시피 씬('어떻게 만들었나' 노드) 구성용
  history: (id: string) => historyFetch(`/api/generations/${pathPart(id)}/history`),

  // 연결된 가계 전체 그래프(노드+엣지+루트) — 구성탭 히스토리 트리용
  historyTree: (id: string) => {
    const isCurrent = captureShareRead();
    return jsonFetch<HistoryGraph>(`/api/generations/${pathPart(id)}/history-tree`).then(graph => normalizeHistoryGraph(graph, isCurrent));
  },

  // 생성물의 실제 크레딧·소요시간(정보 팝업) — generation_metrics(매칭 실제값·허브 소요시간)
  ktGenerationReferences: (id: string) =>
    jsonFetch<{ state: "ok" | "none" | "unknown"; references: Generation["references"]; missing_roles: string[] }>(
      `/api/app-windows/kt-generations/${pathPart(id)}/references`, {
        method: "POST", headers: { [EXPECT_ACCOUNT_HEADER]: getAccountNamespace() },
      }),

  ktGenerationInfo: (id: string) =>
    jsonFetch<{ elapsed_seconds: number | null; missing_roles?: string[] }>(`/api/app-windows/kt-generations/${pathPart(id)}/info`, {
      method: "POST", headers: { [EXPECT_ACCOUNT_HEADER]: getAccountNamespace() },
    }),

  generationMetrics: (id: string, signal?: AbortSignal) =>
    jsonFetch<{
      est_credits: number | null;
      real_credits: number | null;
      credit_source: string | null;
      elapsed_seconds: number | null;
    }>(`/api/generations/${pathPart(id)}/metrics`, signal ? { signal } : undefined),

  // 현재 연결 대상의 구독 정보. 생성 정보는 저장된 comfy_run을 사용한다.
  comfySubscription: () =>
    jsonFetch<{ target: "cloud" | "local"; tier: string | null }>(`/api/comfy/subscription`),
  comfyGenerationWorkflow: (id: string) =>
    jsonFetch<{ workflow: string | null; comfy_public?: import("./lib/comfyWorkflow").ComfyPublic }>(`/api/comfy/generations/${pathPart(id)}/workflow`),

  // 생성 직후 파생 부모(들) 일괄 기록 — 서버가 전이 축소(조상 잉여 엣지 제거)해 가장 가까운 부모만 남김
  deriveFrom: (id: string, parentIds: string[]) =>
    historyFetch(`/api/generations/${pathPart(id)}/derive-from`, {
      method: "POST",
      body: jsonBody({ parent_ids: parentIds }),
    }),

  facets: (tab: "my" | "team" = "my", signal?: AbortSignal) =>
    jsonFetch<Facets>(`/api/facets?tab=${tab}`, { signal }),

  models: () => jsonFetch<ModelInfo[]>("/api/models"),
  voices: (cursor?: string) => jsonFetch<{ items: import("./types").VoiceInfo[]; cursor?: string | null }>(`/api/voices${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ""}`),
  voice: (id: string) => jsonFetch<import("./types").VoiceInfo>(`/api/voices/${pathPart(id)}`),

  // 모델별 CLI 조절 가능 파라미터(동적 옵션)
  // CLI 는 비워 둘 수 있는 옵션의 타입을 "boolean|null"·"integer|null" 로 준다(Nano Banana 2.1 이 처음).
  // 화면은 타입을 그대로 비교해 그리므로 뒤의 "|null" 을 떼어 ON/OFF·숫자 칸으로 그려지게 한다.
  modelParams: (jobSetType: string, fresh = false) =>
    jsonFetch<import("./types").ModelParamsOut>(
      `/api/models/${pathPart(jobSetType)}/params${fresh ? "?fresh=true" : ""}`,
    ).then((r) => ({
      ...r,
      params: (r.params ?? []).map((p) => ({ ...p, type: String(p.type ?? "").replace(/\|null$/, "") })),
    })),

  // 예상 크레딧 추정(잡 생성 안 함) — Generate 버튼 표시용
  // videoRef = 영상 수정 창이 고칠 영상의 힉스필드 작업 id — 영상 수정 견적은 영상이 있어야 나온다
  estimateCost: (model: string, params: Record<string, unknown>, prompt = "", fresh = false, videoRef = "") =>
    jsonFetch<import("./types").CostEstimate>("/api/cost", {
      method: "POST",
      body: jsonBody({ model, params, prompt, ...(fresh ? { fresh: true } : {}), ...(videoRef ? { video_ref: videoRef } : {}) }),
    }),

  // View 타임라인 '합쳐진 영상' 다운로드 — 서버가 클립들을 ffmpeg 로 하나의 mp4 로 병합해 반환.
  //  timing = 재생 창에서 길이를 건드렸을 때만(클립 길이·Time·반복) — 없으면 원래 길이로 붙인다.
  mergeVideos: async (
    srcs: string[],
    name: string,
    timing?: { durs: (number | null)[]; total?: number; loop: boolean },
  ): Promise<Blob> => {
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    const t = getAuthToken();
    if (t) headers["Authorization"] = `Bearer ${t}`;
    const res = await fetch("/api/merge", {
      method: "POST",
      headers,
      body: jsonBody({ srcs, name, ...timing }),
    });
    if (!res.ok) await throwHttpError(res, "/api/merge");
    if (timing && res.headers.get("X-MVHub-Merge-Timing") !== "1") {
      void res.body?.cancel().catch(() => {});
      throw new MergeTimingUnsupportedError();
    }
    return res.blob();
  },

  // 계정 상태(연결·크레딧·이메일) — 하단 상태줄 클릭 시 수동 조회
  account: () =>
    jsonFetch<{ connected: boolean; credits: number | null; email: string; plan: string }>(
      "/api/account",
    ),

  // ── 제공자 신원 (작성자 표기 기준) ──────────────────────────
  // {uid(불변 앵커), name(편집 가능 표시이름), email}. CLI 이메일에서 기본값을 잡음.
  provider: () =>
    jsonFetch<{ uid: string | null; name: string | null; email: string | null }>(
      "/api/provider",
    ),

  ...projectApi,
  workspaces: sharedWorkspaces,

  // 팀 크레딧 집계(에이전트가 push 때 보고한 마지막 잔액 기준)
  credits: () => jsonFetch<import("./types").CreditSummary>("/api/credits"),

  // 로그인 계정 본인이 에이전트로 보고한 힉스필드 상태(크레딧·워크스페이스) — 비-하우스 계정 메뉴용
  accountHf: () => jsonFetch<import("./types").ReportedHfStatus>("/api/account/hf"),

  // 내 에이전트 연결 상태(롱폴 대기 중인가) — 연결 점 표시용
  agentStatus: () => jsonFetch<{ connected: boolean; hf_hold?: "mismatch" | "unknown" }>("/api/agent/status"),
  // 서버 콘솔 패널 — cmd 창에 보이던 정보(버전·CLI·에이전트/허브 로그 꼬리). 로컬 전용.
  consoleSummary: () =>
    jsonFetch<import("./types").ConsoleSummary>("/api/console/summary"),
  cliCheck: () => jsonFetch<{ required?: string | null }>("/api/cli-check"),
  // 앱 내 '종료' 확인 후 — 앱 창을 OS 측에서 닫아 정상 종료 절차로 이어지게 한다. 로컬 전용.
  closeApp: () =>
    jsonFetch<{ ok: boolean }>("/api/console/close-app", { method: "POST" }),
  // 로컬 텔레메트리(매니징) push 대기·실패 상태 — 조용히 묻히던 실패 가시화(read-only)
  syncStatus: () =>
    jsonFetch<{
      pending: number;
      failed: number;
      last_error: string | null;
      oldest_dirty: string | null;
      last_success_at: string | null;
      account_report_pending: number;
      account_report_failed: number;
      account_report_last_error: string | null;
      account_report_oldest_dirty: string | null;
      account_report_last_success_at: string | null;
    }>(
      "/api/sync-status",
    ),
  // "내 작업 올리기" — 내 에이전트를 깨워 로컬 결과물을 즉시 push
  agentSync: () =>
    jsonFetch<{ ok: boolean; connected: boolean }>("/api/agent/sync", { method: "POST" }),
  // "생성물 재점검" — 최신 N개를 known-필터 없이 강제 재전송해 힉스필드 상태와 대조·정정
  agentReinspect: () =>
    jsonFetch<{ ok: boolean; connected: boolean }>("/api/agent/reinspect", { method: "POST" }),
  // 과거 전체 가져오기 — 로컬 CLI 로그인 권한으로 MCP cursor를 끝까지 순회한다.
  historyImportStart: () =>
    jsonFetch<HistoryImportStatus>("/api/ingest/history/start", { method: "POST" }),
  historyImportStatus: () =>
    jsonFetch<HistoryImportStatus>("/api/ingest/history/status"),

  ...authApi,

  // prepare*가 제출 버튼 1회의 UUID를 클로저에 보관한다. 같은 클로저를 HTTP 재시도에
  // 다시 호출하면 키가 유지되고, 새 버튼 동작은 새 클로저라 별도 유료 요청이 된다.
  prepareCreate: (body: GenerationCreateBody, workspace: WorkspaceContext, link?: SubmissionCanvasLink, idempotencyKey?: string) => prepareCreateSubmission(body, workspace, link, captureSubmissionScope(workspace), idempotencyKey).send,
  create: (body: GenerationCreateBody, workspace: WorkspaceContext = { scope: "unknown", id: null, name: null }, link?: SubmissionCanvasLink, key?: string) => createGeneration(body, workspace, link, key, captureSubmissionScope(workspace)),
  prepareRegenerate: (id: string, body: RegenerateBody, workspace: WorkspaceContext, link?: SubmissionCanvasLink, idempotencyKey?: string) => prepareRegenerateSubmission(id, body, workspace, link, captureSubmissionScope(workspace), idempotencyKey).send,
  regenerate: (id: string, body: RegenerateBody, workspace: WorkspaceContext = { scope: "unknown", id: null, name: null }, link?: SubmissionCanvasLink, key?: string) => regenerateGeneration(id, body, workspace, link, key, captureSubmissionScope(workspace)),

  confirmGenerationNotSubmitted: (generationId: string) =>
    jsonFetch<{ ok: boolean; applied: boolean }>(
      `/api/gen-requests/by-generation/${pathPart(generationId)}/confirm-not-submitted`,
      {
        method: "POST",
        body: jsonBody({ confirmed_not_submitted: true }),
      },
    ),

  resolveCanvasGenerationLinks: async (attemptIds: string[]) => {
    const links: import("./lib/canvasGenerationRecovery").ResolvedCanvasGenerationLink[] = [];
    for (const page of chunked(Array.from(new Set(attemptIds)), 200)) {
      const result = await jsonFetch<{
        links: import("./lib/canvasGenerationRecovery").ResolvedCanvasGenerationLink[];
      }>("/api/gen-requests/canvas-links/resolve", {
        method: "POST",
        body: jsonBody({ attempt_ids: page }),
      });
      links.push(...result.links);
    }
    return { links };
  },

  repairCanvasGenerationLinks: async (canvasLinks: CanvasGenerationLink[]) => {
    const links: import("./lib/canvasGenerationRecovery").ResolvedCanvasGenerationLink[] = [];
    for (const page of chunked(canvasLinks, 100)) {
      const result = await jsonFetch<{
        links: import("./lib/canvasGenerationRecovery").ResolvedCanvasGenerationLink[];
      }>("/api/gen-requests/canvas-links/repair", {
        method: "POST",
        body: jsonBody({ links: page }),
      });
      links.push(...result.links);
    }
    return { links };
  },

  canvasGenerationCandidates: (limit = 50) => {
    const isCurrent = captureShareRead();
    return jsonFetch<{ items: Generation[] }>(
      `/api/gen-requests/canvas-candidates?limit=${Math.max(1, Math.min(limit, 100))}`,
    ).then((result) => ({ ...result, items: normalizeGenerations(result.items, isCurrent) }));
  },

  // 지난 카드 소속 — (생성물, 씬, 카드)만 가볍게. '지금 붙어 있나'는 서버가 모르므로
  // 로컬 씬 목록으로 거르고(canvasDetached), 살아남은 것만 getGenerationsBatch 로 본문을 받는다.
  //  scope="scene" 은 이 캔버스만(인덱스를 타 즉시), "other" 는 다른 캔버스(훑어야 해서 요청 시만).
  //  한 쪽씩 준다 — 거른 뒤 모자라면 next 커서로 이어 읽는다(상한으로 끊으면 오래된 복구
  //  대상이 영영 안 보인다). 구서버는 next 가 없어 한 쪽에서 끝난다.
  cardGenerationHistory: (
    sceneId: string,
    scope: "scene" | "other" = "scene",
    cursor?: CardHistoryCursor | null,
  ) => {
    const params = new URLSearchParams({ scene_id: sceneId, scope });
    if (cursor) {
      params.set("cursor_ts", String(cursor.ts));
      params.set("cursor_id", cursor.id);
      params.set("cursor_scene", cursor.scene);
      params.set("cursor_card", cursor.card);
    }
    return jsonFetch<{ links: CardHistoryLink[]; next?: CardHistoryCursor | null }>(
      `/api/gen-requests/canvas-history?${params.toString()}`,
    ).then((result) => ({
      links: Array.isArray(result.links) ? result.links : [],
      next: result.next ?? null,
    }));
  },

  claimCanvasGenerationCandidate: (generationId: string, sceneId: string, cardId: string) =>
    jsonFetch<{ ok: boolean }>("/api/gen-requests/canvas-candidates/claim", {
      method: "POST",
      body: jsonBody({ generation_id: generationId, scene_id: sceneId, card_id: cardId }),
    }),

  setTags: (id: string, tags: string[], assertCurrent?: () => void) =>
    generationFetch(`/api/generations/${pathPart(id)}/tags`, {
      method: "PUT",
      body: jsonBody({ tags }),
    }, false, assertCurrent),

  setTagsBatch: async (items: { id: string; tags: string[] }[], auto = false, assertCurrent?: () => void) => {
    // 서버 배치 상한(500) 초과 선택은 조각으로 나눠 순차 저장 — 예전 단건 fan-out처럼
    // 개수 무관하게 동작하되, 부분 실패는 succeeded/failed 로 합산해 그대로 알린다.
    const out = { succeeded: [] as string[], failed: [] as string[] };
    const chunks = chunked(items);
    for (let index = 0; index < chunks.length; index += 1) {
      let res: { succeeded: string[]; failed: string[] };
      try {
        res = await jsonFetch<{ succeeded: string[]; failed: string[] }>(
          "/api/generations/tags/batch",
          { method: "PUT", body: jsonBody({ items: chunks[index], auto }) }, undefined, { beforeAttempt: assertCurrent },
        );
      } catch (error) {
        // 뒤 묶음의 요청이 실패해도 앞 묶음의 성공은 버리지 않는다(조작 규칙 42) — 전엔 통째로 던져, 500건이 저장됐는데 호출부가
        //  "600건 실패"라고 했다. 실패한 묶음과 아직 안 보낸 나머지를 실패로 돌려준다. 첫 묶음부터 실패하면 저장된 것이 없으니 그대로 던진다.
        if (index === 0) throw error;
        out.failed.push(...chunks.slice(index).flat().map((item) => item.id));
        break;
      }
      out.succeeded.push(...res.succeeded);
      out.failed.push(...res.failed);
    }
    return out;
  },

  setGenerationWorkspace: (
    generationIds: string[],
    operation: "assign" | "remove",
    workspace: { id: string; name: string },
    team = false,
  ) => {
    if (generationIds.length > 500) {
      return Promise.reject(new Error("한 번에 최대 500개 생성물까지 변경할 수 있습니다"));
    }
    const path = team
      ? "/api/generations/workspace/team-batch"
      : "/api/generations/workspace/batch";
    return jsonFetch<GenerationWorkspaceBatchResponse>(path, {
      method: "PUT",
      body: jsonBody({
        generation_ids: generationIds,
        operation,
        workspace_id: workspace.id,
        workspace_name: workspace.name,
      }),
    }).then((result) => ({
      ...result,
      updates: result.updates.map((update) => ({
        ...update,
        generation: normalizeGenerationPromptCompatibility(update.generation),
      })),
    }));
  },

  workspaceCommandOptions: () =>
    jsonFetch<{ workspaces: { id: string; name: string }[] }>(
      "/api/workspaces/available",
    ),

  // 전역(auto) 태그를 이 카드에 부여/해제(교체). 신규 전역태그 생성은 사이드바 전용.
  setGenAutoTags: (id: string, auto_tags: string[], assertCurrent?: () => void) =>
    generationFetch(`/api/generations/${pathPart(id)}/auto-tags`, {
      method: "PUT",
      body: jsonBody({ auto_tags }),
    }, false, assertCurrent),

  // 태그 전역 삭제(모든 생성본에서 제거) — 에셋 T 패널 ✕ 와 동일
  deleteTag: (tag: string) =>
    jsonFetch<{ removed: number }>(`/api/tags/${pathPart(tag)}`, {
      method: "DELETE",
    }),

  // 힉스필드에 안 올라간 로컬 유령 실패(failed+job_id 없음) 일괄 삭제
  clearFailed: () =>
    jsonFetch<{ removed: number }>("/api/generations/clear-failed", {
      method: "POST",
      body: jsonBody({}),
    }),
  // 힉스필드에서 삭제된 내 생성물을 찾아 휴지통으로 보냄(무료 점검 — generate get)
  trashHfMissing: () =>
    jsonFetch<{
      checked: number;
      trashed: number;
      server_checked?: number;
      server_trashed?: number;
    }>("/api/generations/trash-hf-missing", {
      method: "POST",
      body: jsonBody({}),
    }),
  // generation 1건 삭제(로컬 기록만)
  deleteGeneration: (id: string) =>
    jsonFetch<{ deleted: boolean }>(`/api/generations/${pathPart(id)}`, { method: "DELETE" }),

  // 휴지통 복구 — deleted_at 해제(카탈로그 정상 표시로)
  restoreGeneration: (id: string) =>
    jsonFetch<{ restored: boolean }>(`/api/generations/${pathPart(id)}/restore`, { method: "POST" }),

  // 자동 태그(별도 네임스페이스) — 필터 사이드바 +버튼/×
  autoTags: () => jsonFetch<{ auto_tags: string[] }>(`/api/auto-tags`),
  createAutoTag: (name: string) =>
    jsonFetch<{ ok: boolean; name: string }>(`/api/auto-tags`, {
      method: "POST",
      body: jsonBody({ name }),
    }),
  deleteAutoTag: (name: string) =>
    jsonFetch<{ removed: number }>(`/api/auto-tags/${pathPart(name)}`, {
      method: "DELETE",
    }),

  setColorsBatch: async (ids: string[], color: string | null, assertCurrent?: () => void) => {
    const out = { succeeded: [] as string[], failed: [] as string[] };
    const chunks = chunked(ids);
    for (let index = 0; index < chunks.length; index += 1) {
      assertCurrent?.(); // 계정이 바뀌었으면 여기서 던진다 — 저장 실패와 따로 다룬다(호출부가 구별한다)
      let res: { succeeded: string[]; failed: string[] };
      try {
        res = await jsonFetch<{ succeeded: string[]; failed: string[] }>(
          "/api/generations/colors/batch",
          { method: "PUT", body: jsonBody({ items: chunks[index].map((id) => ({ id, color })) }) },
        );
      } catch (error) {
        // 뒤 묶음의 요청이 실패해도 앞 묶음의 성공은 버리지 않는다(위 setTagsBatch 와 같다 — 조작 규칙 42)
        if (index === 0) throw error;
        out.failed.push(...chunks.slice(index).flat());
        break;
      }
      out.succeeded.push(...res.succeeded);
      out.failed.push(...res.failed);
    }
    return out;
  },

  // 소스 라이브러리 등록/해제(@이름)
  setSource: (id: string, name: string | null, is_source = true) =>
    generationFetch(`/api/generations/${pathPart(id)}/source`, {
      method: "PUT",
      body: jsonBody({ name, is_source }),
    }),

  // 생성본 코멘트 스레드(공유, 에셋과 별개) — 글·답글. 팀 공유 대상.
  genComments: (genId: string, mode: "open" | "refresh" = "open") => readGenComments(genId, mode),
  // 캐시된 코멘트(없으면 undefined) — 패널이 먼저 그려놓고 뒤에서 갱신해 체감 딜레이 제거
  genCommentsCached: (genId: string): Comments | undefined => {
    const cached = genCommentsCache.get(genCommentsCacheKey(genId));
    return cached?.current() ? cached.comments : undefined;
  },
  // 호버 시 미리 불러와 캐시를 채운다(에러 무시) — 클릭 전에 준비되게.
  // 이미 캐시에 있으면 재요청 안 함(호버 연타 방지) — 최신화는 패널이 열릴 때 한다.
  prefetchGenComments: (genId: string): void => {
    if (api.genCommentsCached(genId)) return;
    void readGenComments(genId, "hover").catch(() => {});
  },
  addGenComment: (
    genId: string,
    text: string,
    parent_id?: string | null,
    isPrivate = false,
  ) =>
    jsonFetch<{ id: string }>(`/api/generations/${pathPart(genId)}/comments`, {
      method: "POST",
      body: jsonBody({ text, parent_id: parent_id ?? null, private: isPrivate }),
    }),
  // 크게 보기 코멘트 그림(설계 크게보기_코멘트그림 §10 C1·C5) — 그림이 있을 때만 이 경로(글만이면 위의 옛 경로 — 옛 서버도 받는다).
  //  코멘트 id 는 화면이 정한다: 답을 못 받았으면 같은 id·같은 내용으로 다시 보내도 하나만 생긴다(같은 id·다른 내용 = 409).
  addGenCommentV2: (
    genId: string,
    body: { id: string; text: string; parent_id: string | null; private: boolean; drawings: import("./types").CommentDrawingIn[] },
  ) =>
    jsonFetch<{ id: string; result: "created" | "replayed" | "present"; drawings: { id: string; content_hash: string }[] }>(
      `/api/generations/${pathPart(genId)}/comments-v2`,
      { method: "POST", body: jsonBody(body) },
    ),
  // 그림 1장의 획 — 브라우저 캐시에 두지 않는다(서버도 no-store)
  commentDrawing: (commentId: string, drawingId: string, init?: RequestInit) =>
    jsonFetch<import("./types").CommentDrawingBody>(
      `/api/generation-comments/${pathPart(commentId)}/drawings/${pathPart(drawingId)}`,
      { cache: "no-store", ...init },
    ),
  // 영상 그림의 미리보기(JPEG) — 없으면 404(정상 계약 — 화면은 획만 보인다)
  commentDrawingThumb: async (commentId: string, drawingId: string, init?: RequestInit): Promise<Blob> => {
    const url = `/api/generation-comments/${pathPart(commentId)}/drawings/${pathPart(drawingId)}/thumb`;
    const res = await fetch(url, { cache: "no-store", ...init });
    if (!res.ok) await throwHttpError(res, url);
    return res.blob();
  },
  editGenComment: (commentId: string, text: string) =>
    jsonFetch<{ ok: boolean }>(`/api/generation-comments/${pathPart(commentId)}`, {
      method: "PUT",
      body: jsonBody({ text }),
    }),
  deleteGenComment: (commentId: string) =>
    jsonFetch<{ ok: boolean }>(`/api/generation-comments/${pathPart(commentId)}`, { method: "DELETE" }),
  // 코멘트 한 건 확인(패널에서 NEW 코멘트 클릭) → 그 행만 seen 처리. 전부 seen 이면 카드 C 뱃지 꺼짐.
  markGenCommentSeen: (commentId: string) =>
    jsonFetch<{ ok: boolean }>(`/api/generation-comments/${pathPart(commentId)}/seen`, {
      method: "POST",
      body: jsonBody({}),
    }),
  // 여러 카드의 코멘트 배지(수·미확인)만 배치로 가볍게 조회. 목록 전체 reload 없이 배지만
  // 주기 갱신할 때 쓴다(팀 코멘트 실시간 반영). 프록시 중이면 서버 스레드 기준으로 위임된다.
  commentCounts: async (genIds: string[], signal?: AbortSignal) => {
    const current = captureShareRead();
    const check = () => {
      if (!current() || signal?.aborted) throw new OperationContextChangedError();
    };
    // 서버 배치 상한(500)을 한 번이라도 넘기면 요청 전체가 422 로 거절돼 배지 폴이 영영 멈춘다
    // (폴 쪽 catch 가 삼킴) → 상한 이하 조각으로 나눠 물어보고 응답을 다시 합친다.
    const out: Record<string, { comment_count: number; has_unread: boolean }> = {};
    for (const chunk of chunked(genIds)) {
      check();
      const page = await jsonFetch<Record<string, { comment_count: number; has_unread: boolean }>>(
        `/api/generations/comment-counts`,
        { method: "POST", body: jsonBody({ gen_ids: chunk }), signal },
      );
      check();
      Object.assign(out, page);
    }
    return out;
  },

  // 스포트라이트 @/# 피커: 소스를 이름(query) 또는 태그(tag)로 검색.
  // assetProject/assetDir 를 주면 에셋 파트 소스(그 폴더로 스코프)도 합류한다.
  searchSources: (query?: string, tag?: string, assetProject?: string, assetDir?: string) => {
    const isCurrent = captureShareRead();
    const q = new URLSearchParams();
    if (query) q.set("query", query);
    if (tag) q.set("tag", tag);
    if (assetProject) q.set("asset_project", assetProject);
    if (assetDir) q.set("asset_dir", assetDir);
    return jsonFetch<Generation[]>(`/api/sources?${q.toString()}`).then(items => normalizeGenerations(items, isCurrent));
  },

  // 팀 공유 해제(내가 공유한 것 되돌리기). ⚠️ 최종(골드)이면 409
  unpublish: (id: string, generation?: Generation) =>
    shareFetch(id, "unpublish", {
      method: "POST",
      body: jsonBody({}),
    }, generation),

  ...sharedApi,

  // v02 CMS — PM·Supervisor 최종(골드) 지정/해제. 공유 없으면 finalize 가 함께 발행.
  finalize: (id: string, generation?: Generation) =>
    shareFetch(id, "finalize", { method: "POST" }, generation),
  // 해제는 '최종 전의 보류'로 되돌린다(restore_held — Jay 2026-10-14): 최종이 되던 순간에 보류였던 것은 보류로, 나머지는 공유로.
  //  옛 서버는 모르는 쿼리를 무시한다(전처럼 공유로). 목표를 고르는 전환(setReviewState 의 final-review)은 고른 대로다.
  unfinalize: (id: string, generation?: Generation) =>
    shareFetch(id, "unfinalize", { method: "POST" }, generation, new URLSearchParams({ restore_held: "1" })),
  hold: (id: string, generation?: Generation) => reviewFetch(id, "hold", undefined, generation),
  unhold: (id: string, generation?: Generation) => reviewFetch(id, "unhold", undefined, generation),
  setReviewState: (generation: Generation, state: ReviewAction): Promise<Generation> => {
    // 최종 해제+다음 상태는 새 원자 API 한 번으로. 구서버에 옵션을 보내 무시당하지 않는다.
    if (generation.is_final && state !== "final") return reviewFetch(generation.id, "final-review", state, generation);
    if (state === "held") return reviewFetch(generation.id, "hold", undefined, generation);
    if (state === "shared") return reviewFetch(generation.id, "unhold", undefined, generation);
    return shareFetch(generation.id, state === "final" ? "finalize" : "unpublish", { method: "POST" }, generation);
  },

  // 공유 탭 '내 워크스페이스 / 재생성' 앞단 — 남의 공유 원본을 이 PC 에서 찾거나 받아 온다(재생성은 prepareRegenerate 로)
  regenSource: (id: string) =>
    generationFetch(`/api/generations/${pathPart(id)}/regen-source`, {
      method: "POST",
      body: jsonBody({}),
    }),

  ...assetsApi,
};
