import type {
  AssetComment,
  AssetMeta,
  AssetMount,
  AssetTree,
  CommentDrawingBody,
  CommentDrawingIn,
  ProjectsInfo,
} from "../types";

export interface AssetCommentV2Body {
  id: string;
  project: string;
  path: string;
  text: string;
  parent_id: null;
  private: boolean;
  drawings: CommentDrawingIn[];
  expected_target: "local" | "server";
  expected_server_url: string | null;
  expected_server_account: string | null;
}
import { chunked } from "./batching";
import {
  assetCommentsUrl,
  assetFileUrl as buildAssetFileUrl,
  assetMetaUrl,
  assetThumbUrl as buildAssetThumbUrl,
  assetTreeUrl,
} from "./assetUrls";
import { authFormHeaders, getAuthToken, jsonBody, jsonFetch, throwHttpError } from "./http";
import { pathPart, withQuery } from "./url";
import { captureOperationContext } from "../app/operationContext";
import { getConnectionKey, getAccountNamespace } from "./accountScope";
import { EXPECT_ACCOUNT_HEADER } from "./hubFeatures";
import type { AssetImportTarget, AssetReferenceIdentity, AssetSyncReceipt } from "../shared/contracts/assets";
import type { AssetDestinationRow, AssetDestinationSelection, AssetDestinationTarget, AssetDestinationResult, AssetDestinationWorker } from "../shared/contracts/assets";

// The diagnostic harness sets this only for MVHUB_DRAG_TRACE=1 runs, before page load.
// No server API or persistent browser setting is changed by this diagnostic switch.
export const nativeDragTraceEnabled = () =>
  (window as Window & { __MVHUB_DRAG_TRACE__?: boolean }).__MVHUB_DRAG_TRACE__ === true;
type NativeDragSegment = { stage: string; at_ms: number; elapsed_ms: number };
let nativeDragTraceSequence = 0;
let nativeDragEdge: { at: number; cards: number; request_id: string; segments: NativeDragSegment[]; sent: boolean } | null = null;
function emitNativeDragTrace(entry: object): void {
  queueMicrotask(() => {
    try { console.info("native_drag", entry); }
    catch { /* Diagnostic output must not affect input ownership or transmission. */ }
  });
}
export function traceNativeDragSegment(stage: string, at?: number): void {
  if (!nativeDragEdge) return;
  const time = at ?? performance.now();
  nativeDragEdge.segments.push({ stage, at_ms: time, elapsed_ms: time - nativeDragEdge.at });
}
export function traceNativeDragEdge(at: number, cards: number, pointerTimeStamp?: number): () => void {
  const edge = { at, cards, request_id: `${Math.trunc(performance.timeOrigin)}:${++nativeDragTraceSequence}`,
    segments: [] as NativeDragSegment[], sent: false };
  nativeDragEdge = edge;
  if (pointerTimeStamp !== undefined) traceNativeDragSegment("pointer_event", pointerTimeStamp);
  traceNativeDragSegment("callback_enter", at);
  return () => {
    if (nativeDragEdge === edge) nativeDragEdge = null;
    if (!edge.sent) emitNativeDragTrace({ stage: "frontend_segments", request_id: edge.request_id, time_origin_ms: performance.timeOrigin,
      cards: edge.cards, outcome: "not_sent", segments: edge.segments });
  };
}

export interface NativeDropTrace {
  request_id: string;
  time_origin_ms: number;
  at: number;
  segments: (NativeDragSegment & NativeDropDetails)[];
  queued: boolean;
}
// Only synchronous D command execution owns this slot; nested commands restore it.
export let activeNativeDropTrace: NativeDropTrace | undefined;
export interface NativeDropDetails {
  card_id?: string; card_ids?: string[]; count?: number; elapsed_work_ms?: number;
  height_reads?: number; width_reads?: number; dom_count?: number; shape?: string;
  ratio_unmeasured?: number; rendered?: number; kind_counts?: Record<string, number>; keep_reasons?: Record<string, number>;
}
interface NativeDropObservation {
  owner: object; trace: NativeDropTrace; ids: Set<string>; remaining: Set<string>;
  scope?: { sceneKey: string; authKey: string }; layoutStarted?: boolean; committed?: boolean; frame?: number;
}
let nativeDropOwners: WeakMap<object, NativeDropObservation[]> | undefined;
let nativeDropScopes: Set<NativeDropObservation> | undefined;

/** Callers check nativeDragTraceEnabled before allocating trace-only arguments. */
export function traceNativeDropSegment(trace: NativeDropTrace, stage: string,
  details?: NativeDropDetails, at?: number): void {
  const time = at ?? performance.now();
  trace.segments.push({ stage, at_ms: time, elapsed_ms: time - trace.at, ...details });
  if (trace.queued) return;
  trace.queued = true;
  queueMicrotask(() => {
    trace.queued = false;
    const segments = trace.segments.splice(0);
    try { console.info("native_drag", { stage: "frontend_drop", request_id: trace.request_id,
      time_origin_ms: trace.time_origin_ms, segments }); }
    catch { /* Diagnostic output must not affect the drop. */ }
  });
}
export function beginNativeDropTrace(pointerTimeStamp: number): NativeDropTrace {
  const at = performance.now();
  const trace: NativeDropTrace = { request_id: `${Math.trunc(performance.timeOrigin)}:${++nativeDragTraceSequence}`,
    time_origin_ms: performance.timeOrigin, at, segments: [], queued: false };
  traceNativeDropSegment(trace, "drop_event", undefined, pointerTimeStamp);
  traceNativeDropSegment(trace, "drop_begin", undefined, at);
  return trace;
}
export function withNativeDropTrace<T>(trace: NativeDropTrace, run: () => T): T {
  const previous = activeNativeDropTrace;
  activeNativeDropTrace = trace;
  try { return run(); }
  finally { activeNativeDropTrace = previous; }
}
export function registerNativeDropTrace(owner: object, trace: NativeDropTrace, cardIds: string[], currentCards: readonly { id: string }[],
  scope?: { sceneKey: string; authKey: string }): void {
  nativeDropOwners ??= new WeakMap();
  const pending = nativeDropOwners.get(owner) ?? [];
  const existing = new Set(currentCards.map(card => card.id));
  const ids = new Set(cardIds.filter(id => !existing.has(id)));
  const entry: NativeDropObservation = { owner, trace, ids, remaining: new Set(ids), scope };
  pending.push(entry);
  if (scope) { nativeDropScopes ??= new Set(); nativeDropScopes.add(entry); }
  nativeDropOwners.set(owner, pending);
  traceNativeDropSegment(trace, "cards_prepared", { card_ids: cardIds });
}
export function finishNativeDropTrace(owner: object, trace: NativeDropTrace, acceptedIds: string[]): void {
  traceNativeDropSegment(trace, "command_result", { card_ids: acceptedIds });
  const pending = nativeDropOwners?.get(owner);
  if (!pending) return;
  for (const entry of pending) if (entry.trace === trace) {
    const accepted = new Set(acceptedIds);
    for (const id of entry.remaining) if (!accepted.has(id)) entry.remaining.delete(id);
    for (const id of entry.ids) if (!accepted.has(id)) entry.ids.delete(id);
  }
  if (!acceptedIds.length) {
    for (const entry of pending) if (entry.trace === trace) removeNativeDropObservation(owner, entry);
  }
}
function removeNativeDropObservation(owner: object, entry: NativeDropObservation): void {
  if (entry.frame !== undefined) cancelAnimationFrame(entry.frame);
  nativeDropScopes?.delete(entry);
  const next = nativeDropOwners?.get(owner)?.filter(item => item !== entry);
  if (next?.length) nativeDropOwners!.set(owner, next);
  else nativeDropOwners?.delete(owner);
}
export function clearNativeDropTraces(owner: object): void {
  for (const entry of nativeDropOwners?.get(owner) ?? []) removeNativeDropObservation(owner, entry);
}
export function hasNativeDropTrace(owner: object): boolean { return !!nativeDropOwners?.get(owner)?.length; }
export function needsNativeDropRenderCounts(owner: object, currentCards: readonly { id: string }[]): boolean {
  return nativeDropOwners?.get(owner)?.some(entry => !entry.committed && currentCards.some(card => entry.ids.has(card.id))) ?? false;
}
export function nativeDropScopeTraces(sceneKey: string, authKey: string, owner?: object): NativeDropTrace[] {
  return [...(nativeDropScopes ?? [])].filter(entry => entry.owner === owner && entry.scope?.sceneKey === sceneKey && entry.scope.authKey === authKey).map(entry => entry.trace);
}
export function traceNativeDropObservation(owner: object, stage: string, details?: NativeDropDetails, currentCards?: readonly { id: string }[]): void {
  for (const entry of nativeDropOwners?.get(owner) ?? []) {
    if (stage === "render_counts" && entry.committed) continue;
    if (currentCards && !currentCards.some(card => entry.ids.has(card.id))) continue;
    traceNativeDropSegment(entry.trace, stage, details);
  }
}
export function traceNativeDropReactBegin(owner: object, currentCards: readonly { id: string }[]): void {
  for (const entry of nativeDropOwners?.get(owner) ?? []) {
    if (entry.layoutStarted || !currentCards.some(card => entry.ids.has(card.id))) continue;
    entry.layoutStarted = true;
    traceNativeDropSegment(entry.trace, "react_layout_begin");
  }
}
export function traceNativeDropDom(owner: object, cardId: string): void {
  for (const entry of nativeDropOwners?.get(owner) ?? []) {
    if (!entry.remaining.delete(cardId)) continue;
    traceNativeDropSegment(entry.trace, "dom_attached", { card_id: cardId });
  }
}
export function traceNativeDropReactCommit(owner: object, currentCards: readonly { id: string }[]): void {
  const pending = nativeDropOwners?.get(owner);
  if (!pending) return;
  const present = new Set(currentCards.map(card => card.id));
  for (const entry of pending) {
    if (entry.committed) continue;
    // A synchronous flush of an older edit must not consume the D observation.
    if (![...entry.ids].some(id => present.has(id))) continue;
    // The applied snapshot, including culled cards, excludes command rejections.
    for (const id of entry.remaining) if (!present.has(id)) entry.remaining.delete(id);
    entry.committed = true;
    traceNativeDropSegment(entry.trace, "react_layout_commit", { count: entry.remaining.size });
    traceNativeDropSegment(entry.trace, "dom_summary", { dom_count: entry.ids.size - entry.remaining.size });
    entry.frame = requestAnimationFrame(at => {
      if (!nativeDragTraceEnabled()) { removeNativeDropObservation(owner, entry); return; }
      traceNativeDropSegment(entry.trace, "next_frame", { dom_count: entry.ids.size - entry.remaining.size }, at);
      entry.frame = requestAnimationFrame(second => {
        if (nativeDragTraceEnabled()) traceNativeDropSegment(entry.trace, "next_frame_2", { dom_count: entry.ids.size - entry.remaining.size }, second);
        removeNativeDropObservation(owner, entry);
      });
    });
  }
}

/** 결과·레퍼런스를 Windows 끌기로 꺼낼 때 — generationAssets 는 그 결과의 그 파일만(캔버스 대표·레퍼런스), assets·urls 는 레퍼런스의 어셋·원격 파일. */
export interface NativeGenerationDragOptions {
  dragId?: string;
  discardPrepared?: boolean;
  cacheOnly?: boolean;
  grabbedId?: string;
  generationAssets?: { generation_id: string; file_path: string }[];
  assets?: { project: string; path: string }[];
  urls?: string[];
  orderedItems?: ({ kind: "generation"; generation_id: string; file_path?: string }
    | { kind: "asset"; project: string; path: string } | { kind: "url"; url: string })[];
}

/** 지금 서버·계정의 전송 상태 — needs_check 는 다시 시도로 못 고친다(역할·저장 위치가 있어야 끝난다). */
export interface AssetTransferSummary {
  waiting: number;
  failed: number;
  needs_check: number;
  unsendable?: number; // 보충이 파일을 못 찾아 건너뛴 수 — 옛 허브에는 없다
  rescanning?: boolean; // 보충이 다시 보는 중이라 건너뛴 수가 아직 최종이 아니다
}
export interface AssetSyncStatus {
  items: AssetSyncReceipt[];
  destinations?: AssetDestinationRow[];
  context?: string;
  worker?: AssetDestinationWorker;
  generation_destinations?: { id: string; generation_id: string; project_name: string; relative_dir: string; state: string; ready: number; total: number; last_error?: string | null }[];
  summary?: AssetTransferSummary; // 옛 허브에는 없다
}

export interface ImportedAsset extends AssetReferenceIdentity {
  project: string; path: string; name: string; type: string;
  reused?: boolean; sha256?: string; bytes?: number; discard_token?: string; sync_state?: string;
}

export interface AssetUploadResult {
  saved: string[];
  skipped: string[];
  excluded_generations?: number;
  queued?: { sync_id?: string; asset_content_id: string; file_path: string; name: string;
    sync_state: string; revision?: string; destination_project?: string; destination_dir?: string }[];
}

function appendImportTarget(fd: FormData, target?: AssetImportTarget): void {
  if (target?.target_project_id) fd.append("target_project_id", target.target_project_id);
  if (target?.target_workspace_id) fd.append("target_workspace_id", target.target_workspace_id);
}

/** 로컬 백업 보관 정책(허브·계정별) — 설정 '자료 관리' 의 고르는 칸. 분 단위·세트 수. */
export interface BackupPolicyValues {
  quiet_minutes: number;
  min_interval_minutes: number;
  recent: number;
  daily_days: number;
  weekly_weeks: number;
}

export interface BackupPolicyView {
  policy: BackupPolicyValues;
  version: number;
  source: "default" | "saved" | "invalid";
  choices: Record<keyof BackupPolicyValues, number[]>;
}

/** 줄이는 정책의 미리보기 — 지울 세트가 있으면 confirm_token 을 같이 보내야 저장된다. */
export interface BackupPolicyPreview {
  delete_count: number;
  delete_bytes: number;
  delete_oldest_at: string | null;
  delete_newest_at: string | null;
  oldest_kept_at: string | null;
  blocked: string | null;
  confirm_token: string | null;
}

export interface BackupRetentionStatus {
  policy: BackupPolicyValues & { version: number; source: string };
  set_count: number;
  oldest_created_at: string | null;
  newest_created_at: string | null;
  total_bytes: number;
  latest_set_bytes: number;
  estimated_max_bytes: number | null;
  reasons: Record<string, number>;
  unregistered: number;
  incomplete: number;
  sidecar_invalid: number;
  sequence_conflict: number;
  blocked: string | null;
  inverted: number;
  leftovers: number;
  leftover_bytes: number;
  delete_failed: number;
  last_error: { code: string; at: string } | null;
}

export interface BackupContinuityStatus {
  local: {
    set_count: number;
    latest_created_at: string | null;
    latest_file_count: number;
    retention?: BackupRetentionStatus;
  };
  shared: {
    automatic: boolean;
    state: string;
    pending: number;
    failed: number;
    oldest_pending_at?: string | null;
    unsent_roles?: ("content" | "trash" | "agent_chat" | "asset_mounts")[];
    last_attempt_at: string | null;
    last_success_at: string | null;
    last_error_code: string | null;
  };
}

export interface ServerBackupVersion {
  name: string;
  backup_set_id?: string;
  size: number;
  mtime: number;
  kind?: "set";
  roles?: string[];
  created_at?: string | null;
  app_version?: string | null;
  schema_version?: number;
  device?: { device_id?: string; device_name?: string };
  summary?: {
    generations?: number;
    tags?: number;
    canvases?: number;
    timelines?: number;
    assets?: number;
    projects?: number;
    trash?: number;
    meaningful_records?: number;
  };
  parent_backup_set_id?: string | null;
  is_current?: boolean;
  branch_status?: "current" | "history" | "conflict";
}

export interface ResolveLibraryDialogResult {
  ok: boolean;
  message: string;
  process_id: number;
  library_name: string;
  library_path: string;
}

export interface ResolveLibraryProject {
  name: string;
  folder_path: string;
  mtime: number;
  size: number;
}

export interface ResolveLibraryProjectsResult {
  library_name: string;
  library_path: string;
  projects: ResolveLibraryProject[];
}

export interface ResolveProjectOpenResult {
  status: "complete";
  project_name: string;
  already_open: boolean;
  message: string;
  library_name: string;
}

export interface ResolveLaunchState {
  running: boolean;
  window: boolean;
}

// 카드 정보 — Project.db 복사본에서 읽는다. 해상도·fps 는 모든 타임라인이 같을 때만 온다.
export interface ResolveProjectDetail {
  timelines: number;
  width?: number;
  height?: number;
  fps?: number;
}

/** 자동 동기화에 사용할 서버 기준본을 고른다.
 * 충돌본이 더 최근에 올라왔더라도 서버가 활성화한 current를 우선한다.
 * 구버전 서버처럼 current 표식이 없을 때만 수신 시각이 가장 최신인 세트를 사용한다.
 */
export function selectCurrentServerBackup(
  backups: ServerBackupVersion[],
): ServerBackupVersion | null {
  const sets = backups.filter((backup) => backup.kind === "set");
  return (
    sets.find((backup) => backup.is_current || backup.branch_status === "current")
    ?? sets.reduce<ServerBackupVersion | null>(
      (latest, backup) => (!latest || backup.mtime > latest.mtime ? backup : latest),
      null,
    )
  );
}

// 선택 워크스페이스를 쿼리로 — 팀을 고른 동안에는 그 팀 프로젝트 폴더만 보이게 한다
// (생성 탭과 같은 규칙). 개인·미선택이면 파라미터 없이 전체. 수동 등록 폴더는 서버에서
// 이 필터를 타지 않으므로 언제나 보인다.
function workspaceQuery(workspaceId?: string): string {
  const id = workspaceId?.trim();
  return id ? `?workspace_id=${encodeURIComponent(id)}` : "";
}

let mutationRevision = 0;
const statusRequests = new Map<string, Promise<AssetSyncStatus>>();

function assetSyncStatus(view: "full" | "items" = "full"): Promise<AssetSyncStatus> {
  const op = captureOperationContext({ scope: "unknown", id: null, name: null });
  // 이 API는 프로젝트를 지정하지 않고 계정 전체를 읽는다.
  const key = JSON.stringify([op.accountNamespace, getConnectionKey(), op.sessionEpoch, op.authority,
    op.serverOrigin, null, view, mutationRevision]);
  const current = statusRequests.get(key);
  if (current) return current;
  const request = jsonFetch<AssetSyncStatus>("/api/local-asset-sync/status?view=" + view).finally(() => {
    if (statusRequests.get(key) === request) statusRequests.delete(key);
  });
  statusRequests.set(key, request);
  return request;
}

function assetChanged<T>(result: T): T {
  mutationRevision++;
  return result;
}

export const assetsApi = {
  // Assets(구성) 패널
  assetProjects: (workspaceId?: string) =>
    jsonFetch<ProjectsInfo>(`/api/assets/projects${workspaceQuery(workspaceId)}`),

  // 외부 폴더 등록(마운트) — 임의 경로 폴더에 이름을 붙여 프로젝트처럼 추가
  assetMounts: (workspaceId?: string) =>
    jsonFetch<{ mounts: AssetMount[]; restore_id?: string | null; restore_invalid?: boolean }>(`/api/assets/mounts${workspaceQuery(workspaceId)}`),
  addAssetMount: (name: string, path: string, restoreId?: string) =>
    jsonFetch<{ mounts: AssetMount[] }>("/api/assets/mounts", {
      method: "POST",
      body: jsonBody({ name, path, ...(restoreId ? { restore_id: restoreId } : {}) }),
    }),
  confirmAssetMount: (name: string, path: string, restoreId: string) =>
    jsonFetch<{ mounts: AssetMount[] }>("/api/assets/mounts/confirm", {
      method: "POST", body: jsonBody({ name, path, restore_id: restoreId }),
    }),
  delAssetMount: (name: string, restored?: { path: string; restore_id: string }) =>
    jsonFetch<{ mounts: AssetMount[] }>(`/api/assets/mounts/${pathPart(name)}${restored ? `?${new URLSearchParams(restored)}` : ""}`, {
      method: "DELETE",
    }),

  // 원경로에서 사라진 소스를 내용 지문으로 폴더에서 찾아 다시 연결(필요할 때만 도는 일괄 작업).
  relinkBrokenSources: () =>
    jsonFetch<{ relinked: number }>("/api/assets/sources/relink", {
      method: "POST",
    }),

  // 못 찾는 소스는 해제하되, 재매칭 가능한 것은 먼저 다시 잇는다(relinked).
  pruneBrokenSources: () =>
    jsonFetch<{ pruned: number; relinked: number; items: string[] }>(
      "/api/assets/sources/prune",
      { method: "POST" },
    ),

  // fresh=true 면 백엔드 트리 캐시를 건너뛰고 다시 훑는다(변경된 파일 버전 즉시 반영 — 창 포커스 재조회).
  assetTree: (project: string, fresh = false) =>
    jsonFetch<AssetTree>(assetTreeUrl(project, fresh)),

  // 프로젝트 루트의 @davinci를 Resolve 프로젝트 라이브러리로 연결한다(Connect 까지). 이미 등록돼 있으면 창을 열지 않는다.
  openResolveLibraryConnectDialog: (project: string, dir: string) =>
    jsonFetch<ResolveLibraryDialogResult>("/api/assets/resolve-library/connect-dialog", {
      method: "POST",
      body: jsonBody({ project, dir }),
    }),

  resolveLibraryProjects: (project: string, dir: string) =>
    jsonFetch<ResolveLibraryProjectsResult>(
      withQuery("/api/assets/resolve-library/projects", { project, dir }),
    ),

  openResolveLibraryProject: (
    project: string,
    dir: string,
    name: string,
    folderPath: string,
    // 이 열기가 부른 켜기의 번호(launchResolve 응답) — 켜는 동안엔 이것이 맞는 열기만 서버가 Resolve 로 보낸다.
    launchId = "",
  ) =>
    jsonFetch<ResolveProjectOpenResult>(
      "/api/assets/resolve-library/open",
      {
        method: "POST",
        body: jsonBody({
          project,
          dir,
          name,
          folder_path: folderPath,
          launch_id: launchId,
        }),
      },
    ),

  // 프로젝트마다 Resolve 가 저장해 둔 대표 그림(JPEG base64, 저장 순서)과 카드 정보. 키 = "<folder_path>/<name>".
  // details 는 2026-09-22 추가 — 옛 서버엔 없다.
  resolveLibraryThumbnails: (project: string, dir: string) =>
    jsonFetch<{ thumbnails: Record<string, string[]>; details?: Record<string, ResolveProjectDetail> }>(
      withQuery("/api/assets/resolve-library/thumbnails", { project, dir }),
    ),

  // Resolve 가 꺼져 있으면 켜고 바로 돌아온다. 준비는 resolveLaunchState 로 본다.
  // launch_id 는 이번에 실제로 켰을 때만 온다(다른 화면이 켜는 중이면 빈 값).
  launchResolve: () =>
    jsonFetch<{ status: "running" | "starting"; launch_id?: string }>("/api/assets/resolve-library/launch", {
      method: "POST",
    }),

  resolveLaunchState: () =>
    jsonFetch<ResolveLaunchState>("/api/assets/resolve-library/launch-state", {
      cache: "no-store",
    }),

  // 파일 URL (원본/미리보기). 프록시를 통해 백엔드가 서빙.
  assetFileUrl: buildAssetFileUrl,

  // 리사이즈 썸네일 URL(이미지 전용) — 그리드/리스트 스크롤 성능용. 디스크 캐시.
  assetThumbUrl: buildAssetThumbUrl,

  // raw 경로가 썸네일화 가능하면 리사이즈 URL, 아니면 원본 그대로.
  thumbOrRaw: (raw: string, w = 512) =>
    raw && (raw.startsWith("/media/") || raw.startsWith("http"))
      ? withQuery("/api/media-thumb", { src: raw, w })
      : raw,

  // 외부 파일 가져오기(드롭 업로드) → 현재 폴더(dir)에 저장. multipart 라 jsonFetch 미사용.
  uploadAssets: async (project: string, dir: string, files: File[]) => {
    const fd = new FormData();
    fd.append("project", project);
    fd.append("dir", dir);
    for (const f of files) fd.append("files", f);
    const res = await fetch("/api/assets/upload", {
      method: "POST",
      body: fd,
      headers: authFormHeaders(),
    });
    if (!res.ok) await throwHttpError(res, "/api/assets/upload");
    mutationRevision++;
    return res.json() as Promise<AssetUploadResult>;
  },
  importAssetGenerations: (project: string, dir: string, generationIds: string[]) =>
    jsonFetch<AssetUploadResult>("/api/assets/import-generations", {
      method: "POST", headers: { [EXPECT_ACCOUNT_HEADER]: getAccountNamespace() },
      body: jsonBody({ project, dir, generation_ids: generationIds }),
    }).then(assetChanged),

  // 붙여넣은 그림·부분수정 결과를 **그 프로젝트 폴더**의 imports 에 저장 → 레퍼런스용 asset 정보 반환.
  // (2026-09-28: 전엔 이 PC 안 captures 폴더라 씬을 남에게 주면 빈칸이었다.)
  // 붙여넣기·부분수정 그림은 이 PC 설치 폴더(captures)에 저장된다(Jay 2026-09-29 옛 방식).
  uploadCapture: async (blob: Blob, target?: AssetImportTarget) => {
    const fd = new FormData();
    fd.append("file", blob, "capture.png");
    appendImportTarget(fd, target);
    const res = await fetch("/api/assets/capture", {
      method: "POST",
      body: fd,
      headers: authFormHeaders(),
    });
    if (!res.ok) await throwHttpError(res, "/api/assets/capture", "캡쳐 업로드 실패");
    mutationRevision++;
    return res.json() as Promise<ImportedAsset>;
  },

  // 캡처 고아 정리 — 부분 수정의 생성 요청이 서버에 커밋되지 않은 확정 실패(400/422)로
  // 끝났을 때만 호출(신규 업로드 토큰 필수). 실패해도 조용히 무시된다(fire-and-forget).
  discardCapture: (token: string) =>
    jsonFetch<{ ok: boolean }>("/api/assets/capture-discard", {
      method: "POST",
      body: JSON.stringify({ token }),
    }),

  // 프롬프트/캔버스/트레이 외부 드롭 파일 → **이 PC 설치 폴더(imports)** 에 저장(Jay 2026-09-29 옛 방식).
  // 서버에 같은 내용이 있으면 자동 복구(/locate)가 원본으로 이어 준다.
  uploadReferenceFiles: async (files: File[], target?: AssetImportTarget) => {
    const fd = new FormData();
    for (const f of files) fd.append("files", f);
    appendImportTarget(fd, target);
    const res = await fetch("/api/assets/reference-import", {
      method: "POST",
      body: fd,
      headers: authFormHeaders(),
    });
    if (!res.ok) await throwHttpError(res, "/api/assets/reference-import");
    mutationRevision++;
    return res.json() as Promise<{
      // sha256·bytes = 나중에 원본이 옮겨져도 내용으로 다시 찾기 위한 지문(씬 레퍼런스에 함께 보관).
      saved: ImportedAsset[];
      skipped: string[];
    }>;
  },

  assetSyncStatus,
  controlAssetDestinations: (action: "approve" | "retarget" | "remove", context: string, items: AssetDestinationSelection[], target?: AssetDestinationTarget, workspaceId?: string) =>
    jsonFetch<AssetDestinationResult>(`/api/local-asset-sync/destinations/${action}${action === "retarget" ? workspaceQuery(workspaceId) : ""}`, {
      method: "POST", headers: { [EXPECT_ACCOUNT_HEADER]: getAccountNamespace() }, body: jsonBody({ context, items, ...target }),
    }).then(assetChanged),
  retryAssetSync: () => jsonFetch<AssetSyncStatus>("/api/local-asset-sync/retry", { method: "POST" }).then(assetChanged),
  registerAssetReference: (file_path: string, target: AssetImportTarget, expected_asset_content_id?: string) =>
    jsonFetch<ImportedAsset>("/api/local-asset-sync/register", {
      method: "POST", body: jsonBody({ file_path, ...target, expected_asset_content_id }),
    }).then(assetChanged),
  resolveManagedAssets: (asset_content_ids: string[], project_id: string, previous_location_ids?: Record<string, string[]>) =>
    jsonFetch<{ items: AssetSyncReceipt[] }>("/api/local-asset-sync/resolve?view=items", {
      method: "POST", body: jsonBody({ asset_content_ids, project_id, previous_location_ids }),
    }),

  // 옛 씬의 '이 PC 안 사본' 참조를 프로젝트 폴더 원본으로 옮겨 주는 조회(내용 지문으로 찾는다).
  // 정확히 한 프로젝트에서 찾혔을 때만 fixed 에 담겨 온다 — 나머지는 그대로 둔다.
  // workspaceId — 그 캔버스 탭에 지정된 공간. 서버가 그 공간의 프로젝트 폴더부터 찾는다.
  // scanId — 자동 복구 한 번을 가리킨다. 같은 id 의 요청들은 서버의 첫 스캔을 같이 쓴다.
  // fingerprints — 토큰 → 참조가 든 내용 지문(2026-09-29). 사본이 이 PC 에 없어도 내용으로 찾게 한다.
  // signal — 멈춘 NAS 에 요청이 영원히 매달리지 않게 부르는 쪽이 시간 한도를 건다.
  // includeRender — '레퍼런스 찾기' 단추만 켠다. PM 프로젝트의 render 폴더까지 훑는다(2026-09-29).
  locateAssets: (
    tokens: string[],
    workspaceId = "",
    scanId = "",
    fingerprints: Record<string, { sha256: string; bytes: number }> = {},
    signal?: AbortSignal,
    includeRender = false,
    registryIds: Record<string, string> = {}, // 토큰 → 에셋 대장 번호(2026-09-30, 모든 참조가 같은 번호일 때만)
  ) =>
    jsonFetch<{
      fixed: {
        token: string;
        project: string;
        path: string;
        sha256?: string;
        bytes?: number;
        registry_asset_id?: string; // 에셋 대장이 확인한 자리(2026-09-30)
      }[];
      unresolved: string[];
      missing: string[]; // 이 PC 에서도 안 열리고 서버 어디에도 없다(2026-09-29)
      local: string[]; // 이 PC 설치 폴더 안 사본에만 있다
      open?: string[]; // 이미 이 PC 에서 열린다(2026-09-29 — 옛 서버엔 없다)
      incomplete?: string[]; // 끝까지 못 훑어 판정을 못 끝냈다 — 기억하지 않고 다음 실행에 다시 묻는다
      open_ids?: Record<string, string>; // 열리는 참조의 에셋 대장 번호(토큰 → 번호, 2026-09-30 — 옛 허브엔 없다)
      // 판정 보류의 이유(토큰 → 이유) — 캔버스가 빨간 테두리 안에 적는다(2026-09-30 — 옛 허브엔 없다)
      held?: Record<string, { why: string; count: number; projects: string[] }>;
    }>("/api/assets/locate", {
      method: "POST",
      body: JSON.stringify({
        tokens,
        workspace_id: workspaceId,
        scan_id: scanId,
        fingerprints,
        include_render: includeRender,
        registry_ids: registryIds,
      }),
      signal,
    }),

  // 내 로컬 DB(메타데이터) 가져오기 — 통째 교체(다른 PC에서 내보낸 .db).
  importDb: async (file: File) => {
    const fd = new FormData();
    fd.append("file", file);
    const res = await fetch("/api/db/import", { method: "POST", body: fd });
    if (!res.ok) await throwHttpError(res, "/api/db/import");
    return res.json() as Promise<{ ok: boolean }>;
  },

  backupContinuity: () =>
    jsonFetch<BackupContinuityStatus>("/api/db/backup-continuity"),
  backupPolicy: () => jsonFetch<BackupPolicyView>("/api/db/backup-policy"),
  // 줄이는 값이면 서버가 409 confirm_required(미리보기 포함)로 돌려준다 — dry_run 으로 먼저 묻고 토큰을 싣는다.
  saveBackupPolicy: (body: BackupPolicyValues & { version: number; dry_run?: boolean; confirm_token?: string | null }) =>
    jsonFetch<{
      saved: boolean;
      version: number;
      preview: BackupPolicyPreview;
      // failed = 이번에 새로 지우려다 못 지운 수 · resume_failed = 지우다 멈춘 세트를 이어 지우다 또 못 지운 수
      applied?: { deleted: number; failed: number; resume_failed?: number; blocked: string | null };
    }>("/api/db/backup-policy", {
      method: "PUT",
      body: jsonBody(body),
    }),
  backupNow: () => jsonFetch<{ ok: boolean; file: string | null }>("/api/backup", { method: "POST" }),
  serverBackups: () =>
    jsonFetch<{ backups: ServerBackupVersion[] }>("/api/db/server-backups"),
  serverRestore: (backupSetId: string) =>
    jsonFetch<{
      ok: boolean;
      relogin_required: boolean;
      backup_set_id: string;
      continuity_updated: boolean;
      activation_synced: boolean;
    }>(`/api/db/server-restore/${pathPart(backupSetId)}`, { method: "POST" }),

  // OS 파일 탐색기에서 원본 위치 열기(해당 파일 선택)
  revealAsset: (project: string, path: string) =>
    jsonFetch<{ ok: boolean }>(`/api/assets/reveal`, {
      method: "POST",
      body: jsonBody({ project, path }),
    }),

  // 선택한 원본 이미지 파일들을 OS 클립보드에 '파일 목록'(CF_HDROP)으로 올린다(Windows·로컬 전용).
  // → 외부 대화창(claude.ai)에서 Ctrl+V 로 여러 장이 한 번에 첨부됨. 반환 count=올린 개수, skipped=제외 개수.
  clipboardCopyFiles: (project: string, paths: string[]) =>
    jsonFetch<{ ok: boolean; count: number; skipped: number }>(`/api/assets/clipboard-copy`, {
      method: "POST",
      body: jsonBody({ project, paths }),
    }),

  nativeAssetDragCapabilities: () =>
    jsonFetch<{ supported: boolean }>("/api/assets/native-drag-capabilities"),
  nativeGenerationDrag: (generationIds: string[], prepare: boolean, startedAtMs: number, signal: AbortSignal,
    options?: NativeGenerationDragOptions) => {
    const edge = !prepare ? nativeDragEdge : null;
    if (edge) traceNativeDragSegment("json_begin");
    const body = jsonBody({ generation_ids: generationIds, prepare, started_at_ms: startedAtMs,
          ...(options?.dragId ? { drag_id: options.dragId } : {}),
          ...(options?.discardPrepared ? { discard_prepared: true } : {}),
        ...(options ? { cache_only: !!options.cacheOnly, grabbed_id: options.grabbedId } : {}),
        ...(options?.generationAssets?.length ? { generation_assets: options.generationAssets } : {}),
        ...(options?.assets?.length ? { assets: options.assets } : {}),
        ...(options?.urls?.length ? { urls: options.urls } : {}),
        ...(options?.orderedItems?.length ? { ordered_items: options.orderedItems } : {}) });
    if (edge) traceNativeDragSegment("json_end");
    const headers: Record<string, string> = { [EXPECT_ACCOUNT_HEADER]: getAccountNamespace() };
    if (edge) headers["X-MVHub-Drag-Trace-Request"] = edge.request_id;
      return jsonFetch<{ ready?: boolean; files?: number; total?: number; generation_ids?: string[]; items?: { generation_id: string; files: number; state: string }[]; dropped?: boolean; reason?: string; missing?: number; message?: string }>("/api/assets/native-drag-generations", {
      method: "POST",
      ...(getAuthToken() ? { credentials: "omit" as const } : {}),
      headers,
      body,
      signal,
    }, undefined, edge ? { beforeAttempt: () => {
      traceNativeDragSegment("fetch");
      edge.sent = true;
      emitNativeDragTrace({ stage: "frontend_edge_to_fetch", request_id: edge.request_id, cards: edge.cards, time_origin_ms: performance.timeOrigin,
        started_at_ms: startedAtMs, elapsed_ms: edge.segments[edge.segments.length - 1].elapsed_ms,
        segments: edge.segments });
    } } : undefined);
  },
  nativeAssetDrag: (project: string, paths: string[], startedAtMs: number, signal: AbortSignal) =>
      jsonFetch<{ dropped: boolean; reason?: string; missing?: number; files?: number; total?: number; message?: string }>("/api/assets/native-drag", {
      method: "POST",
      ...(getAuthToken() ? { credentials: "omit" as const } : {}),
      headers: { [EXPECT_ACCOUNT_HEADER]: getAccountNamespace() },
      body: jsonBody({ project, paths, started_at_ms: startedAtMs }),
      signal,
    }),

  // 분리 창 파일별 메타데이터
  assetMeta: (project: string) => jsonFetch<Record<string, AssetMeta>>(assetMetaUrl(project)),

  // 파일 코멘트 스레드(공유)
  assetComments: (project: string, path: string) =>
    jsonFetch<AssetComment[]>(assetCommentsUrl(project, path)),
  addAssetComment: (
    project: string,
    path: string,
    text: string,
    parent_id?: string | null,
    isPrivate = false,
  ) =>
    jsonFetch<{ id: string }>(`/api/assets/comments`, {
      method: "POST",
      body: jsonBody({ project, path, text, parent_id: parent_id ?? null, private: isPrivate }),
    }),
  // 그림 붙인 코멘트(설계 docs/status/어셋코멘트그림_설계_2026-11-05.md §3.2) — 기대값(계정 머리글·저장 대상)을 함께 싣는다.
  //  받는 쪽이 장부를 보기 전에 대조한다(다르면 409 context_changed — 아무것도 안 쓴다).
  addAssetCommentV2: (body: AssetCommentV2Body, expectAccount: string, init?: RequestInit) =>
    jsonFetch<{ id: string; result: "created" | "replayed"; drawings: { id: string; content_hash: string }[] }>(
      `/api/assets/comments-v2`,
      { ...init, method: "POST", body: jsonBody(body), headers: { [EXPECT_ACCOUNT_HEADER]: expectAccount } },
    ),
  assetCommentDrawing: (commentId: string, drawingId: string, init?: RequestInit) =>
    jsonFetch<CommentDrawingBody>(
      `/api/assets/comments/${pathPart(commentId)}/drawings/${pathPart(drawingId)}`,
      { cache: "no-store", ...init },
    ),
  assetCommentDrawingThumb: async (commentId: string, drawingId: string, init?: RequestInit): Promise<Blob> => {
    const url = `/api/assets/comments/${pathPart(commentId)}/drawings/${pathPart(drawingId)}/thumb`;
    const res = await fetch(url, { cache: "no-store", ...init });
    if (!res.ok) await throwHttpError(res, url);
    return res.blob();
  },
  editAssetComment: (id: string, text: string) =>
    jsonFetch<{ ok: boolean }>(`/api/assets/comments/${pathPart(id)}`, {
      method: "PUT",
      body: jsonBody({ text }),
    }),
  deleteAssetComment: (id: string) =>
    jsonFetch<{ ok: boolean }>(`/api/assets/comments/${pathPart(id)}`, { method: "DELETE" }),
  markCommentsRead: (project: string, path: string) =>
    jsonFetch<{ ok: boolean }>(`/api/assets/comments/read`, {
      method: "POST",
      body: jsonBody({ project, path }),
    }),
  setAssetSource: (project: string, path: string, name: string | null, is_source: boolean) =>
    jsonFetch(`/api/assets/source`, {
      method: "PUT",
      body: jsonBody({ project, path, name, is_source }),
    }),
  setAssetSourcesBatch: async (project: string, items: { path: string; name: string | null }[]) => {
    let count = 0;
    for (const chunk of chunked(items)) {
      const res = await jsonFetch<{ ok: boolean; count: number }>(`/api/assets/sources/batch`, {
        method: "PUT",
        body: jsonBody({ project, items: chunk }),
      });
      count += res.count;
    }
    return { ok: true, count };
  },
  // 태그는 더하기·빼기로 보낸다 — 목록 통째로 보내면 같은 계정의 다른 창이 그사이 더한 태그를 지웠다(서버셋 설계 ③).
  //  옛 통째 저장 라우트(/tags·/tags/batch)는 업데이트 전에 열어 둔 창을 위해 허브에 남아 있다.
  //  돌려주는 items = 서버가 합쳐 저장한 태그(다른 창이 더한 것 포함).
  applyAssetTagOps: async (project: string, items: { path: string; add?: string[]; remove?: string[] }[]) => {
    const saved: { path: string; tags: string[] }[] = [];
    for (const chunk of chunked(items)) {
      const res = await jsonFetch<{ ok: boolean; items?: { path: string; tags: string[] }[] }>(`/api/assets/tags/ops`, {
        method: "PUT",
        body: jsonBody({ project, items: chunk }),
      });
      saved.push(...(res.items ?? []));
    }
    return { ok: true, count: items.length, items: saved };
  },
  setAssetColorsBatch: async (project: string, paths: string[], color: string | null) => {
    let count = 0;
    for (const chunk of chunked(paths)) {
      const res = await jsonFetch<{ ok: boolean; count: number }>(`/api/assets/colors/batch`, {
        method: "PUT",
        body: jsonBody({ project, paths: chunk, color }),
      });
      count += res.count;
    }
    return { ok: true, count };
  },
};
