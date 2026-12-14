import type { Generation } from "../types";
import { jsonBody, jsonFetch } from "./http";

export interface ResolvePanelPluginStatus {
  state: "not_installed" | "up_to_date" | "outdated" | "newer_installed" | "damaged" | "foreign" | "no_resolve" | "busy" | "deferred" | "permission_denied" | "release_disabled";
  path: string;
  installed_version?: string | null;
  bundled_version?: string | null;
  backup_path?: string;
  reason?: string;
  changed_at?: string | null;
  last_attempt?: { at: string; state: string; reason: string };
}
export const getResolvePanelPluginStatus = () => jsonFetch<ResolvePanelPluginStatus>("/api/resolve/panel-plugin");
export const installResolvePanelPlugin = () => jsonFetch<ResolvePanelPluginStatus>("/api/resolve/panel-plugin/install", { method: "POST" });

export interface ResolveTransferItem {
  generation_id: string;
  folder_path: string;
  filename: string;
  media_type: string;
  local_path: string;
  status: "pending" | "downloaded" | "skipped" | "error";
  error: string | null;
}

export interface ResolveTransferResult {
  format: string;
  version: number;
  transfer_id: string;
  project_id: string;
  project_name: string;
  source_root: string;
  project_former_names?: string[];
  manifest_root: string;
  manifest_path: string;
  status: "pending" | "complete" | "partial" | "failed";
  total: number;
  downloaded: number;
  skipped: number;
  error_count: number;
  items: ResolveTransferItem[];
  resolve_target?: ResolveProjectTarget;
  resolve_import: ResolveImportResult;
}

type TransferSummaryInput = Pick<ResolveTransferResult,
  "downloaded" | "skipped" | "error_count" | "items" | "resolve_import"
>;

export interface ResolveAssetTransferResult extends TransferSummaryInput {
  format: "mvhub.resolve-asset-transfer";
  version: 1;
  project_id: "";
  project_name: string;
  project_former_names: [];
  manifest_root: string;
  resolve_target: ResolveProjectTarget;
  status: "complete";
  total: number;
}

export interface ResolveProjectTarget {
  project_id: string;
  project_name: string;
}

export interface ResolveImportItem {
  generation_id: string;
  local_path: string;
  media_pool_path: string;
  status: "pending" | "imported" | "skipped" | "error";
  error: string | null;
}

export interface ResolveImportResult {
  status: "pending" | "complete" | "partial" | "failed" | "unavailable";
  project_name: string;
  target_root: string;
  total: number;
  imported: number;
  skipped: number;
  error_count: number;
  error: string | null;
  error_code?: string | null;
  warnings?: string[];
  project_bin_id?: string;
  folder_order_backup?: string;
  items: ResolveImportItem[];
}

export interface ResolveScriptStatus {
  installed: boolean;
  up_to_date: boolean;
  bundled_version: string | null;
  importer_bundled_version?: string | null;
  installed_version: string | null;
  path: string;
  paths?: string[];
  installed_paths?: string[];
  all_users_installed?: boolean;
  warnings?: string[];
  installations?: Array<{
    scope: "current_user" | "all_users";
    path: string;
    importer_path?: string;
    installed: boolean;
    up_to_date: boolean;
    installed_version: string | null;
    importer_installed?: boolean;
    importer_version?: string | null;
    error: string | null;
  }>;
}

export interface ResolveScriptInstallResult extends ResolveScriptStatus {
  changed: boolean;
  previous_version: string | null;
  migrated_paths?: string[];
  backup_paths?: string[];
}

export interface ResolveConnectionStatus {
  status:
    | "ready"
    | "no_project"
    | "not_running"
    | "api_unavailable"
    | "module_unavailable"
    | "python_incompatible"
    // 앱이 Resolve 를 켜는 중 — 서버가 Resolve API 를 부르지 않고 이것만 돌려준다(resolve_status_runner 켜기 창).
    | "starting";
  connected: boolean;
  process_running: boolean;
  project_open: boolean;
  project_id: string;
  project_name: string;
  // 지금 Resolve 가 보고 있는 프로젝트 라이브러리 이름. 구버전 서버엔 없다 — 없으면 '확인 불가'로 다룬다.
  database_name?: string;
  resolve_version?: string;
  resolve_product?: string;
  message: string;
}

export interface ResolveDiagnosticCheck {
  key: string;
  label: string;
  state: "ok" | "warning" | "error" | "info";
  message: string;
  detail: string;
}

export interface ResolveEnvironmentDiagnostics {
  status: "ready" | "menu_ready" | "action_required";
  summary: string;
  checks: ResolveDiagnosticCheck[];
  recommendations: string[];
  script: ResolveScriptStatus;
  connection: ResolveConnectionStatus;
  environment: {
    windows_user: string;
    mvhub_python: { version: string; bits: number; path: string };
    system_pythons: Array<{
      scope: "current_user" | "all_users";
      version: string;
      bits: number | null;
      path: string;
      resolve_menu_compatible: boolean;
    }>;
    resolve_installations: Array<{
      path: string;
      executable: string;
      version: string;
      name: string;
    }>;
    api: {
      module_candidates: string[];
      existing_module_paths: string[];
      library_candidates: string[];
      library_path: string;
    };
  };
}

export type ResolveSelectionCheck =
  | { ok: true; genIds: string[] }
  | { ok: false; message: string };

/** 화면에서 먼저 설명할 수 있는 오류를 걸러 불필요한 대용량 요청을 만들지 않는다. */
export function checkResolveSelection(selected: Generation[]): ResolveSelectionCheck {
  if (!selected.length) return { ok: false, message: "Resolve로 보낼 결과물을 선택하세요." };
  if (selected.length > 500) {
    return { ok: false, message: "Resolve 전송은 한 번에 최대 500개까지 가능합니다." };
  }
  if (selected.some((generation) => generation.deleted)) {
    return { ok: false, message: "휴지통 항목을 제외한 뒤 Resolve로 보내세요." };
  }
  if (selected.some((generation) => generation.status !== "done")) {
    return { ok: false, message: "렌더가 완료된 결과물만 Resolve로 보낼 수 있습니다." };
  }
  if (selected.some((generation) => !generation.project_id)) {
    return { ok: false, message: "먼저 선택한 결과물을 프로젝트에 배정하세요." };
  }
  if (selected.some((generation) => !generation.folder_path)) {
    return { ok: false, message: "렌더 폴더 위치가 지정된 결과물만 전송할 수 있습니다." };
  }
  if (selected.some((generation) => !generation.assets.length)) {
    return { ok: false, message: "원본 파일이 없는 결과물이 포함되어 있습니다." };
  }
  const projectIds = new Set(selected.map((generation) => generation.project_id));
  if (projectIds.size !== 1) {
    return { ok: false, message: "Resolve 전송은 같은 프로젝트끼리 선택해야 합니다." };
  }
  return {
    ok: true,
    genIds: [...new Set(selected.map((generation) => generation.id))],
  };
}

/**
 * ★"가져온 개수"만 말하면 준비 단계에서 떨어진 원본이 조용히 사라진다. 준비 실패와
 * 가져오기 실패를 합쳐 항상 실패 건수를 함께 적어, 일부만 성공한 전송이 '완료'로
 * 읽히지 않게 한다(백엔드도 같은 경우 manifest status 를 failed 로 확정한다).
 */
export function resolveTransferSummary(result: TransferSummaryInput): string {
  const prepared = result.downloaded + result.skipped;
  const prepareFailed = result.error_count;
  const firstPrepareError = result.items.find((item) => item.status === "error")?.error;
  const imported = result.resolve_import;
  const warnings = imported.warnings?.length ? ` · ${imported.warnings.join(" · ")}` : "";
  if (imported.status === "unavailable") {
    return [
      `원본 ${prepared}개 준비 완료`,
      prepareFailed ? `· 준비 실패 ${prepareFailed}개` : "",
      `· ${imported.error || "Resolve 연결 실패"}`,
    ]
      .filter(Boolean)
      .join(" ") + warnings;
  }
  const importedCount = imported.imported + imported.skipped;
  const failedTotal = prepareFailed + imported.error_count;
  if (failedTotal || imported.status === "failed" || imported.error) {
    const firstImportError = imported.items.find((item) => item.status === "error")?.error;
    const reason = firstImportError || imported.error || firstPrepareError;
    return [
      `Resolve 가져오기 ${importedCount}개 완료 · ${failedTotal}개 실패`,
      reason ? `(${reason})` : "",
      prepareFailed ? `· 원본 준비 실패 ${prepareFailed}개 포함` : "",
    ]
      .filter(Boolean)
      .join(" ") + warnings;
  }
  const existing = imported.skipped ? ` · 기존 ${imported.skipped}개` : "";
  return `Resolve ${imported.imported}개 가져오기 완료${existing} · ${imported.target_root}${warnings}`;
}

/** 닫을 때까지 남길 결과인가(Jay 2026-10-14 — 부분 성공·실패·결과 불명) — 위 요약의 마지막 가지("가져오기 완료")가 아닌 것 전부다:
 *  Resolve 에 못 붙었거나(unavailable) · 준비나 가져오기에서 하나라도 떨어졌거나 · 가져오기가 실패로 끝났다. */
export function resolveTransferNeedsCheck(result: Pick<TransferSummaryInput, "error_count" | "resolve_import">): boolean {
  const imported = result.resolve_import;
  return imported.status === "unavailable" || result.error_count + imported.error_count > 0
    || imported.status === "failed" || !!imported.error || !!imported.warnings?.length;
}

export function createResolveTransfer(
  genIds: string[],
  target?: ResolveProjectTarget,
): Promise<ResolveTransferResult> {
  return jsonFetch<ResolveTransferResult>("/api/resolve/transfers", {
    method: "POST",
    body: jsonBody({
      gen_ids: genIds,
      resolve_project_id: target?.project_id || "",
      resolve_project_name: target?.project_name || "",
    }),
  });
}

export function createResolveAssetTransfer(
  project: string,
  paths: string[],
  target: ResolveProjectTarget,
): Promise<ResolveAssetTransferResult> {
  return jsonFetch<ResolveAssetTransferResult>("/api/resolve/asset-transfers", {
    method: "POST",
    body: jsonBody({
      project, paths,
      resolve_project_id: target.project_id,
      resolve_project_name: target.project_name,
    }),
  });
}

// ── 타임라인 Resolve 보내기(편집 탭) ── 원본 전송에 이어 새 타임라인을 짓는다. 계획은 lib/editResolveExport 가 만든다.
export interface ResolveTimelineBuild {
  // complete = 계획대로 · partial = 타임라인은 생겼지만 계획과 다르다(또는 만들다 멈췄다) · failed·unavailable = 만들지 않았다
  status: "complete" | "partial" | "failed" | "unavailable";
  timeline_name: string;
  timeline_id: string;
  step: string;
  video: number;
  audio: number;
  markers_added: number;
  markers_skipped: number;
  mark: boolean;
  saved: boolean;
  // 되읽어 보니 계획과 다른 자리. short = 자리는 맞고 원본이 짧아 끝만 비었다(한 프레임 이내)
  mismatches: Array<{ track: string; gen_id: string; start: number; expected: number | null; actual: number | null; short: boolean }>;
  short_sources: Array<{ gen_id: string; track: number; start: number; planned: number; actual: number }>;
  warnings: string[];
  error: string | null;
  error_code: string | null;
}

export interface ResolveTimelineResult {
  transfer: ResolveTransferResult;
  timeline: ResolveTimelineBuild;
}

export function createResolveTimeline(
  genIds: string[],
  target: ResolveProjectTarget,
  timeline: unknown,
): Promise<ResolveTimelineResult> {
  return jsonFetch<ResolveTimelineResult>("/api/resolve/timelines", {
    method: "POST",
    body: jsonBody({
      gen_ids: genIds,
      resolve_project_id: target.project_id || "",
      resolve_project_name: target.project_name || "",
      timeline,
    }),
  });
}

// 자식 프로세스가 결과 없이 끝났다 — 타임라인을 만들었는지 알 수 없다(만든 뒤에 죽었을 수 있다)
const TIMELINE_OUTCOME_UNKNOWN = new Set(["child_crashed", "invalid_child_result"]);

/** 한 줄 결과 — '만들었다'고만 말하면 계획과 다르게 놓인 것이 조용히 묻힌다. 다른 점·못 한 것을 모두 같이 적는다. */
export function resolveTimelineSummary(result: ResolveTimelineResult): string {
  const built = result.timeline;
  const name = built.timeline_name;
  // 목록 칸이 빠진 응답에도 죽지 않는다 — 여기서 던지면 이미 지은 타임라인이 '보내기 실패'로 읽힌다
  const warnings = [...new Set([...(built.warnings ?? []), ...(result.transfer.resolve_import?.warnings ?? [])])];
  const mismatches = built.mismatches ?? [];
  if (built.status === "complete") {
    const markers = built.markers_added ? ` · 북마크 ${built.markers_added}` : "";
    // 타임라인은 계획대로다. 그래도 경고(전송 기록을 저장하지 못함 — 서버가 짓고 난 뒤의 일)는 빼지 않는다
    const after = warnings.length ? ` · ${warnings.join(" · ")}` : "";
    return `Resolve 에 타임라인 '${name}' 을 만들었습니다 · 클립 ${built.video}${markers}${after}`;
  }
  if (name) {
    const short = mismatches.filter((item) => item.short).length;
    const moved = mismatches.length - short;
    const reasons = [
      moved ? `자리가 다른 클립 ${moved}개` : "",
      short ? `원본이 짧아 끝이 비는 클립 ${short}개` : "",
      built.error || "",
      ...warnings,
    ].filter(Boolean);
    return `Resolve 에 타임라인 '${name}' 을 만들었지만 확인이 필요합니다 · ${reasons.join(" · ") || "일부를 적용하지 못했습니다"}`;
  }
  if (TIMELINE_OUTCOME_UNKNOWN.has(built.error_code || "")) {
    return `타임라인을 만들었는지 확인하지 못했습니다 — 다시 보내기 전에 Resolve 를 확인하세요 · ${built.error || "결과를 받지 못했습니다"}`;
  }
  const prepareFailed = result.transfer.error_count
    ? ` · 원본 준비 실패 ${result.transfer.error_count}개`
    : "";
  return `타임라인을 만들지 못했습니다 · ${built.error || "Resolve 연결 실패"}${prepareFailed}${warnings.length ? ` · ${warnings.join(" · ")}` : ""}`;
}

/** 닫을 때까지 남길 결과인가 — 계획대로 지은 것(complete)만 아니다: 계획과 다르게 지었다 · 못 지었다 · 지었는지 모른다.
 *  계획대로 지었어도 경고가 붙었으면(지금은 '전송 기록을 저장하지 못했습니다' 하나) 남긴다 — 알림이 지나가면 다시 볼 길이 없다. */
export function resolveTimelineNeedsCheck(result: ResolveTimelineResult): boolean {
  return result.timeline.status !== "complete" || (result.timeline.warnings ?? []).length > 0
    || !!result.transfer.resolve_import?.warnings?.length;
}

export function getResolveConnectionStatus(): Promise<ResolveConnectionStatus> {
  return jsonFetch<ResolveConnectionStatus>("/api/resolve/status", { cache: "no-store" });
}

export function getResolveEnvironmentDiagnostics(): Promise<ResolveEnvironmentDiagnostics> {
  return jsonFetch<ResolveEnvironmentDiagnostics>("/api/resolve/diagnostics", {
    cache: "no-store",
  });
}

export interface ResolvePythonInstallResult {
  ok: boolean;
  version: string;
  installer_path: string;
  message: string;
}

/** 호환 Python이 없는 PC에서 공식 Python 반자동 설치(UAC 승인만 필요)를 시작한다. */
export function startResolvePythonInstall(): Promise<ResolvePythonInstallResult> {
  return jsonFetch<ResolvePythonInstallResult>("/api/resolve/python-install", {
    method: "POST",
  });
}

export function retryResolveTransfer(
  projectId: string,
  transferId: string,
): Promise<ResolveTransferResult> {
  return jsonFetch<ResolveTransferResult>("/api/resolve/transfers/retry", {
    method: "POST",
    body: jsonBody({ project_id: projectId, transfer_id: transferId }),
  });
}

export function getResolveScriptStatus(): Promise<ResolveScriptStatus> {
  return jsonFetch<ResolveScriptStatus>("/api/resolve/script");
}

export function installResolveScript(): Promise<ResolveScriptInstallResult> {
  return jsonFetch<ResolveScriptInstallResult>("/api/resolve/script/install", {
    method: "POST",
  });
}
