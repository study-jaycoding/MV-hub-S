import { ApiPausedError, authFormHeaders, getAuthToken, HttpError, jsonBody, jsonFetch, NO_RESPONSE_MESSAGE, throwHttpError } from "./http";
import { t } from "./i18n";
import { getAccountNamespace, getConnectionKey } from "./accountScope";
import { COMFY_CANVAS_RUNS_FEATURE, COMFY_INPUT_BINDING_FEATURE, COMFY_DYNAMIC_INPUTS_FEATURE, COMFY_SET_DESTINATION_FEATURE, EXPECT_ACCOUNT_HEADER, hubHasFeature, REQUEST_RETRY_FEATURE } from "./hubFeatures";
import type { ComfySetDestination } from "./sceneComfyInputs";
import type { AssetReferenceIdentity } from "../shared/contracts/assets";
import type { ComfyRunRecord, WorkspaceContext } from "../types";
import type { ComfyCanvasAck, ComfyCanvasResolution, ComfyCanvasResolveResponse } from "./comfyRunState";
import { cacheComfyMetadata, comfyMetadataFor, comfyMetadataScope, comfyNeedsDynamicInputs, invalidateComfyMetadata, parseComfyWorkflow, type ComfyMetadata } from "./comfyWorkflow";
import { cacheComfyDisplayMetadata, type ComfyDisplayMetadata } from './comfyDisplayMetadata';

export interface ComfyCanvasSubmission {
  canvas_run: { attempt_id: string; run_group_id: string; group_seq: number; copy_index: number;
    scene_id: string; card_id: string; config_fp: string; input_fp: string };
  save_meta: { name: string };
  isCurrent: () => boolean;
}

export interface ComfyRunContext {
  destination?: ComfySetDestination;
  workspace: WorkspaceContext;
  editedKeys: string[];
  isCurrent?: () => boolean;
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
let parseSequence = 0;
const parseRequests = new Map<string, { pending: number; classes: Map<string, { checked: number | null; sequence: number; forced: boolean }> }>();
const runMetadataRequests = new Map<string, Promise<ComfyParseResult>>();

export function ensureComfyRunMetadata(content: string, isCurrent: () => boolean, parse = comfyApi.parse) {
  const graph = parseComfyWorkflow(content);
  if (!graph.drawable || !graph.nodes.length) return;
  const complete = () => {
    const metadata = Object.values(comfyMetadataFor(content) ?? {});
    return metadata.length > 0 && metadata.every(meta => !meta.incomplete);
  };
  if (complete()) return;
  const scope = comfyMetadataScope();
  const key = JSON.stringify([scope, content]);
  let request = runMetadataRequests.get(key);
  if (!request) {
    request = parse(content, [], true).finally(() => { runMetadataRequests.delete(key); });
    runMetadataRequests.set(key, request);
  }
  return request.then(result => {
    if (!isCurrent() || scope !== comfyMetadataScope()) throw new DOMException(t('노드 정보 대상이 변경되었습니다'), 'AbortError');
    const metadata = Object.values(result.node_metadata ?? {});
    if (!metadata.length || metadata.some(meta => meta.incomplete)) throw new Error(t('현재 노드 정보를 확인하지 못했습니다 — 연결을 확인하고 다시 실행하세요'));
  });
}
const RUN_POLL_MS = 1500; // /run_status 폴링 간격
const RUN_POLL_NET_TOLERANCE = 40; // 상태 폴링의 '일시적' 네트워크 실패 관용 횟수(잡은 서버에서 계속 진행)

// 실행 시 연결된 레퍼런스를 타입별로 실어 보내는 미디어 항목(순서 = 슬롯 채움 순서).
export interface ComfyRunMedia extends AssetReferenceIdentity {
  target?: { node_id: string; field: string; group?: never } | { node_id: string; group: string; field?: never };
  comfySourceIndex?: number;
  type: "image" | "video" | "audio";
  name: string;
  blob: Blob;
  source_url?: string;
  source_gen_id?: string | null;
  role?: string;
}

// ComfyUI 통합 API — 연결 설정·파싱(노출 후보)·단독 실행. 항상 로컬 허브에서 처리(/api/comfy).

// 팀 키 상태(허브 GET) — docs/status/Comfy팀키_서버배포_2026-11-04.md. off = 이 허브가 공유 서버에 묻지 않음(토큰 없음·NO_PROXY·401/403).
export type TeamKeyState = "available" | "stale" | "none" | "unreachable" | "undecryptable" | "off";

export interface ComfySettings {
  comfy_url: string;
  comfy_target: "local" | "cloud";
  comfy_api_key: string; // GET 응답에선 "***"(개인 키 저장됨) 또는 "" (없음)
  has_api_key: boolean;
  comfy_concurrency: number;
  comfy_input_dir: string;
  comfy_key_source?: "team" | "personal"; // 옛 허브는 안 준다 → personal 로 본다
  team_key?: { state: TeamKeyState; updated_at: string | null }; // 키 조각은 없다
}

export interface ComfyParamCandidate {
  node_id: string;
  class_type: string;
  title: string;
  field: string;
  value: string | number | boolean;
  type: "bool" | "number" | "text";
  label: string;
  choices?: (string | number)[] | null; // 드롭다운 후보(있으면)
  curated: boolean; // 라벨/드롭다운 제공(노출 강제 아님)
  exposed: boolean;
}

export interface ComfyMetadataStatus {
  reason: 'ok' | 'team_key_unreachable' | 'team_key_none' | 'team_key_undecryptable' | 'team_key_off'
    | 'personal_key_missing' | 'cloud_key_rejected' | 'cloud_unreachable' | 'local_unreachable'
    | 'cloud_error' | 'local_error' | 'invalid_response' | 'error';
  target: 'cloud' | 'local';
  address?: string;
}

export interface ComfyParseResult {
  metadata_status?: ComfyMetadataStatus;
  node_metadata?: ComfyMetadata;
  metadata_checked_at?: number | null;
  display_metadata?: ComfyDisplayMetadata;
  slots: {
    image_slots: { node_id: string; title: string; class_type: string; field: string; current: unknown }[];
    video_slots: { node_id: string; title: string; class_type: string; field: string; current: unknown; mode: string }[];
    audio_slots?: { node_id: string; title: string; class_type: string; field: string; current: unknown }[];
    unknown_video_like: { node_id: string; class_type: string; inputs: string[] }[];
    node_count: number;
    params: { node_id: string; title: string; fields: unknown[] }[];
  };
  candidates: ComfyParamCandidate[];
  node_count: number;
}

export interface ComfyOutput {
  kind: "image" | "video" | "text";
  url?: string; // 미디어 출력
  text?: string; // 텍스트 출력
}

export interface ComfyRunResult {
  outputs: ComfyOutput[]; // 복수·혼합 출력(SaveText/SaveImage/VideoCombine 등)
  prompt_id: string;
}

// Comfy 출력 → '내 작업' 저장 요청/응답.
export interface ComfySaveRef extends AssetReferenceIdentity {
  url: string;
  type: "image" | "video" | "audio";
  source_gen_id?: string | null;
  name?: string | null;
  source_url?: string | null;
  role?: string | null;
}
export interface ComfySavePayload {
  outputs: { url: string; kind: "image" | "video" | "text" }[];
  name?: string; // 워크플로 이름
  prompt?: string; // 프롬프트(text 파라미터 값)
  params?: Record<string, unknown>;
  inputs?: ComfySaveRef[]; // 연결된 입력 레퍼런스(계보)
  project_id?: string | null;
  folder_path?: string | null;
  tags?: string[];
  elapsed_seconds?: number | null; // 실행 누른→결과 나온 소요시간(초). PM 메트릭용.
}
export interface ComfySaveResult {
  saved: { url: string; generation_id: string; existed: boolean }[];
}

export interface ComfyUnresolvedRun {
  job_id: string;
  phase: string;
  prompt_id: string | null;
  target_kind: string;
  base_host: string | null;
  created_at: number | null;
  last_status_code: number | null;
  last_error_class: string | null;
  outputs: { url: string; kind: "image" | "video"; name: string; downloaded: boolean; acked: boolean; unavailable: string | null }[];
  can_collect: boolean;
  can_resave: boolean;
  can_dismiss: boolean;
  device_matches_current: boolean;
  target_matches_current: boolean;
}

export class ComfyUnresolvedRunError extends HttpError {
  readonly jobId: string;

  constructor(error: HttpError, jobId: string) {
    super(error.status, `${error.message} — ${t("설정의 Comfy 미회수 실행에서 확인하세요. 다시 생성하지 마세요.")}`, error.detail);
    this.name = "ComfyUnresolvedRunError";
    this.jobId = jobId;
  }
}

async function waitForRun(jobId: string, isCurrent?: () => boolean): Promise<ComfyRunResult> {
  let netFails = 0;
  for (;;) {
    await sleep(RUN_POLL_MS);
    if (isCurrent && !isCurrent()) throw new DOMException("실행 확인을 다른 창에 넘겼습니다", "AbortError");
    let data: ComfyRunResult & { state?: string };
    try {
      const url = `/api/comfy/run_status?job_id=${encodeURIComponent(jobId)}`;
      const response = await fetch(url, { headers: authFormHeaders() });
      if (!response.ok) {
        try {
          await throwHttpError(response, url);
        } catch (error) {
          if (response.headers.get("X-Comfy-Unresolved") === "1" && error instanceof HttpError) {
            throw new ComfyUnresolvedRunError(error, jobId);
          }
          throw error;
        }
      }
      data = await response.json();
    } catch (error) {
      if (error instanceof TypeError && netFails < RUN_POLL_NET_TOLERANCE) {
        netFails += 1;
        continue;
      }
      throw error;
    }
    netFails = 0;
    if (Array.isArray(data.outputs)) return data;
  }
}

export const comfyApi = {
  usageRefresh: (generationId: string) => jsonFetch<{ comfy_run: ComfyRunRecord | null; next_refresh_in: number | null }>(
    `/api/comfy/generations/${encodeURIComponent(generationId)}/usage-refresh`, { method: "POST" }),
  resolveCanvasRuns: (attemptIds: string[]) => jsonFetch<ComfyCanvasResolveResponse>("/api/comfy/canvas-runs/resolve", {
    method: "POST", body: jsonBody({ attempt_ids: attemptIds }), headers: { [EXPECT_ACCOUNT_HEADER]: getAccountNamespace() },
  }),
  ackCanvasRun: (receipt: ComfyCanvasAck) => jsonFetch<ComfyCanvasResolution>("/api/comfy/canvas-runs/ack", {
    method: "POST", body: jsonBody(receipt), headers: { [EXPECT_ACCOUNT_HEADER]: getAccountNamespace() },
  }),
  // 없는 UUID 조회도 현재 허브/기기를 돌려준다. 별도 원본 식별 API나 로컬 추정값을 만들지 않는다.
  canvasOrigin: async () => {
    const { runs } = await comfyApi.resolveCanvasRuns([crypto.randomUUID()]);
    const origin = runs[0]?.origin;
    if (!origin?.hub_id || !origin.device_id) throw new Error("Comfy 실행 원본을 확인하지 못했습니다");
    return origin;
  },
  settings: () => jsonFetch<ComfySettings>("/api/comfy/settings"),
  setSettings: async (patch: Partial<Omit<ComfySettings, "has_api_key" | "team_key">>) => {
    const result = await jsonFetch<ComfySettings>("/api/comfy/settings", { method: "PUT", body: jsonBody(patch) });
    invalidateComfyMetadata(); return result;
  },
  health: () => jsonFetch<{ alive: boolean; target: string }>("/api/comfy/health"),
  export: async (content: string, paramValues: Record<string, string | number | boolean>, bound: boolean) => {
    const scope = comfyMetadataScope();
    const result = await jsonFetch<{ content: string; node_metadata: ComfyMetadata }>("/api/comfy/export", {
      method: "POST", body: jsonBody({ content, param_values: paramValues, bound }),
    });
    if (scope !== comfyMetadataScope()) throw new DOMException(t("저장 대상이 변경되었습니다"), "AbortError");
    return result;
  },
  parse: async (content: string, exposed?: string[], forceRefresh = false) => {
    const account = getAccountNamespace(), connection = getConnectionKey(), token = getAuthToken();
    const scope = comfyMetadataScope();
    const key = JSON.stringify([scope, content]);
    const sequence = ++parseSequence;
    const order = parseRequests.get(key) ?? { pending: 0, classes: new Map() };
    if (!order.pending) for (const stamp of order.classes.values()) stamp.forced = false;
    order.pending++; parseRequests.set(key, order);
    try {
      const result = await jsonFetch<ComfyParseResult>("/api/comfy/parse", {
        method: "POST", body: jsonBody({ content, exposed: exposed ?? [], force_refresh: forceRefresh }),
      });
      if (scope !== comfyMetadataScope() || account !== getAccountNamespace() || connection !== getConnectionKey() || token !== getAuthToken())
        throw new DOMException(t('노드 정보 대상이 변경되었습니다'), 'AbortError');
      const checked = typeof result.metadata_checked_at === 'number' && Number.isFinite(result.metadata_checked_at) ? result.metadata_checked_at : null;
      const accepted = new Set<string>();
      const metadata = { ...comfyMetadataFor(content) };
      const names = new Set([...parseComfyWorkflow(content).nodes.map(node => node.classType), ...Object.keys(result.node_metadata ?? {}), ...Object.keys(result.display_metadata?.metadata ?? {})]);
      for (const name of names) {
        const previous = order.classes.get(name);
        if (previous) {
          const comparison = checked !== null && previous.checked !== null ? checked - previous.checked
            : Number(forceRefresh) - Number(previous.forced);
          if (comparison < 0 || comparison === 0 && sequence < previous.sequence) continue;
        }
        order.classes.set(name, { checked: checked ?? previous?.checked ?? null, sequence, forced: forceRefresh });
        accepted.add(name);
        const meta = Object.getOwnPropertyDescriptor(result.node_metadata ?? {}, name)?.value;
        if (meta) Object.defineProperty(metadata, name, { value: meta, enumerable: true, configurable: true, writable: true });
        else delete metadata[name];
      }
      if (accepted.size) cacheComfyMetadata(content, metadata);
      cacheComfyDisplayMetadata(content, result, accepted);
      return result;
    } finally {
      order.pending--;
      if (parseRequests.size > 64) for (const [oldKey, request] of parseRequests) {
        if (!request.pending) { parseRequests.delete(oldKey); break; }
      }
    }
  },
  // Comfy 출력(이미지/영상)을 라이브러리 generation 으로 저장 → '내 작업'에 편입. 텍스트는 서버가 제외.
  saveToLibrary: (payload: ComfySavePayload) =>
    jsonFetch<ComfySaveResult>("/api/comfy/save-to-library", { method: "POST", body: jsonBody(payload) }),
  unresolvedRuns: () => jsonFetch<{ cap: number; used: number; runs: ComfyUnresolvedRun[] }>("/api/comfy/unresolved-runs"),
  collectRun: async (jobId: string): Promise<ComfyRunResult> => {
    const account = getAccountNamespace(), connection = getConnectionKey(), token = getAuthToken();
    const current = hubHasFeature(COMFY_CANVAS_RUNS_FEATURE)
      ? () => account === getAccountNamespace() && connection === getConnectionKey() && token === getAuthToken() : undefined;
    const accepted = await jsonFetch<{ job_id: string }>(`/api/comfy/unresolved-runs/${encodeURIComponent(jobId)}/collect`, { method: "POST" });
    return waitForRun(accepted.job_id, current);
  },
  dismissRuns: (jobIds: string[]) => jsonFetch<{ dismissed: number }>("/api/comfy/unresolved-runs/dismiss", {
    method: "POST", body: jsonBody({ job_ids: jobIds, acknowledged: true }),
  }),
  // 실행 — 멀티파트(FormData). content + param_values(JSON) + media_meta(JSON) + media 파일들.
  // media 순서가 백엔드의 타입별 슬롯 채움 순서를 결정한다.
  //  ★백엔드가 제출/폴링/다운로드를 백그라운드로 분리 → /run 은 즉시 job_id 만 주고, 여기서 /run_status 를
  //   완료까지 짧게 폴링한다. 반환형(ComfyRunResult)은 예전과 동일해 호출부(runComfyRaw·배치 짝)는 안 바뀐다.
  run: async (
    content: string,
    paramValues?: Record<string, string | number | boolean>,
    media?: ComfyRunMedia[],
    projectId?: string,
    canvas?: ComfyCanvasSubmission,
    inputBindingVersion?: 1 | 2,
    context?: ComfyRunContext,
  ): Promise<ComfyRunResult> => {
    if (inputBindingVersion !== undefined && inputBindingVersion !== 1 && inputBindingVersion !== 2)
      throw new Error("지원하지 않는 Comfy 입력 버전입니다");
    const bound = (inputBindingVersion === 1 || inputBindingVersion === 2) || !!media?.some(item => item.target);
    if (bound && !hubHasFeature(COMFY_INPUT_BINDING_FEATURE))
      throw new Error("이 허브는 Comfy 목적 칸 입력을 지원하지 않습니다 — 허브를 업데이트하세요");
    if (context?.destination && !hubHasFeature(COMFY_SET_DESTINATION_FEATURE))
      throw new Error("이 허브는 Comfy SET 목적지를 지원하지 않습니다 — 허브를 업데이트하세요");
    if (bound && comfyNeedsDynamicInputs(content, paramValues ?? {}, media ?? []) && !hubHasFeature(COMFY_DYNAMIC_INPUTS_FEATURE))
      throw new Error("이 허브는 늘어나는 칸·빈 미디어 입력을 지원하지 않습니다 — 허브를 업데이트하세요");
    const fd = new FormData();
    if (bound) fd.append("input_binding_version", "1");
    fd.append("content", content);
    fd.append("param_values", JSON.stringify(paramValues ?? {}));
    if (context) {
      fd.append("workspace", JSON.stringify(context.workspace));
      fd.append("comfy_edited_keys", JSON.stringify(context.editedKeys));
      if (context.destination) {
        fd.append("folder_path", context.destination.folder_path ?? "");
        fd.append("tags", JSON.stringify(context.destination.tags));
        if (context.destination.project_from_set === false) fd.append("project_from_set", "false");
      }
    }
    fd.append("media_meta", JSON.stringify((media ?? []).map((m) => ({ type: m.type,
      source_url: m.source_url, source_gen_id: m.source_gen_id, role: m.role, asset_content_id: m.asset_content_id,
      ...(m.target ? { target: m.target } : {}), ...(m.comfySourceIndex !== undefined ? { source_index: m.comfySourceIndex } : {}) }))));
    const pid = context?.destination ? context.destination.project_id : projectId;
    if (pid) fd.append("project_id", pid);
    if (canvas) {
      fd.append("canvas_run", JSON.stringify(canvas.canvas_run));
      fd.append("save_meta", JSON.stringify(canvas.save_meta));
    }
    for (const m of media ?? []) fd.append("media", m.blob, m.name);
    // 요청표(run_key) — 허브가 재전송 계약을 알릴 때만. 답을 받지 못하면(전송 TypeError·본문 끊김) 1초 뒤 **같은 키·같은 FormData** 로
    //  한 번 더 보낸다 — 허브가 같은 요청이면 처음 잡을 돌려준다(Comfy Cloud 두 번 과금 방지, Jay 결정 2A). 옛 허브엔 지금처럼 한 번만.
    const retry = !!canvas || (hubHasFeature(REQUEST_RETRY_FEATURE) && typeof crypto?.randomUUID === "function");
    if (retry) fd.append("run_key", canvas?.canvas_run.attempt_id || crypto.randomUUID());
    const account = getAccountNamespace(), connection = getConnectionKey();
    const isCurrent = () => account === getAccountNamespace() && connection === getConnectionKey() && (!canvas || canvas.isCurrent()) && (!context?.isCurrent || context.isCurrent());
    const headers = { ...authFormHeaders(), "X-MVHub-Comfy-Protocol": "2", ...(retry ? { [EXPECT_ACCOUNT_HEADER]: getAccountNamespace() } : {}) };
    const send = async () => {
      if ((canvas || context) && !isCurrent()) throw new DOMException("실행 대상이 변경되었습니다", "AbortError");
      const res = await fetch("/api/comfy/run", { method: "POST", body: fd, headers });
      if (!res.ok) await throwHttpError(res, "/api/comfy/run");
      return (await res.json()) as ComfyRunResult & { job_id?: string };
    };
    let first: ComfyRunResult & { job_id?: string };
    try {
      first = await send();
    } catch (error) {
      // 멈춤(다른 탭 로그아웃 — 4B)은 보내지 않은 것이다 — 다시 보내거나 '들어갔을 수 있다'로 바꾸지 않는다(Codex E9)
      if (!retry || error instanceof HttpError || error instanceof ApiPausedError || (error instanceof DOMException && error.name === "AbortError")) throw error;
      await new Promise((done) => setTimeout(done, 1000));
      try {
        first = await send();
      } catch {
        // 다시 보내기가 멈춤으로 못 나갔거나(Codex 61회차) 거절됐어도(62회차) 첫 요청은 들어갔을 수 있다
        throw new Error(NO_RESPONSE_MESSAGE);
      }
    }
    // 구버전 백엔드(동기)는 {outputs} 를 바로 준다 → 재시작 전 새로고침해도 깨지지 않게 그대로 반환.
    if (Array.isArray(first.outputs)) return first;
    const job_id = first.job_id;
    if (!job_id) throw new Error("실행 작업 ID를 받지 못했습니다");

    return waitForRun(job_id, canvas ? isCurrent : undefined);
  },
};
