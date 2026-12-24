// PM 대시보드 API 클라이언트 — 인증/에러 처리는 공용 jsonFetch 를 재사용한다.
import { chunked } from "./batching";
import { isHttpStatus, isRouteMissing, jsonBody, jsonFetch, withRequestTimeout } from "./http";
import { pathPart, withQuery } from "./url";
import type {
  ManageSummary,
  Planning,
  Task,
  TaskPreviewCandidate,
  TaskPreviewResponse,
} from "../components/manage/types";
import { withKstDerived } from "../components/manage/personalWork";
import type { WorkspaceOption } from "../types";
import { withKnownUse } from "./creditPlan";
import type { CreditPlanSaveBody, CreditPlanSettings, CreditPlanView, MyModelPolicy, ReceiptSaveBody, TopupSaveBody } from "./creditPlan";
import type { MemberTableData } from "./memberTable";
import type { ConsoleOverview, HfSyncBody, HfSyncResult } from "./workspaceConsole";

// 구서버(배치 라우트 없음) 판별 — 404/405 만 폴백 사유다. 400/401/403/5xx 를 폴백하면
// 권한·서버 장애가 "구버전"으로 오인돼 조용히 다른 경로로 재시도된다(합의 설계).
function isLegacyServer(error: unknown): boolean {
  return isRouteMissing(error);
}

let warnedLegacyBatch = false;

function warnLegacyBatchOnce(): void {
  if (warnedLegacyBatch) return;
  warnedLegacyBatch = true;
  console.warn("[manage] 공유 서버가 구버전입니다 — 배치 저장을 단건 API로 대신합니다. 서버 업데이트를 권장합니다.");
}

export const manageApi = {
  localTaskPreviews: async (viewerUid: string, items: TaskPreviewCandidate[]) => {
    const result: TaskPreviewResponse = { viewer_uid: viewerUid, items: {} };
    for (const page of chunked(items)) {
      const response = await jsonFetch<TaskPreviewResponse>("/api/manage/local-task-previews", {
        method: "POST", body: jsonBody({ viewer_uid: viewerUid, items: page }),
      });
      if (response.viewer_uid !== viewerUid) throw new Error("로컬 미리보기 계정이 변경되었습니다.");
      Object.assign(result.items, response.items);
    }
    return result;
  },
  summary: (workspaceId?: string) =>
    jsonFetch<ManageSummary>(withQuery("/api/manage/summary", { workspace_id: workspaceId })),
  projectSummary: (workspaceId?: string) =>
    jsonFetch<Pick<ManageSummary, "projects" | "usage_source" | "usage_scope">>(
      withQuery("/api/manage/project-summary", { workspace_id: workspaceId }),
    ),
  workspaces: () =>
    jsonFetch<{ workspaces: WorkspaceOption[] }>("/api/manage/workspaces"),
  taskProjects: (workspaceId: string, includeHistorical = false) =>
    jsonFetch<{
      projects: { id: string; name: string; archived?: number | boolean; workspace_moved?: boolean }[];
    }>(withQuery("/api/manage/task-projects", {
      workspace_id: workspaceId,
      include_historical: includeHistorical || undefined,
    })),
  getPlanning: (pid: string) =>
    jsonFetch<Planning>(`/api/manage/planning/${pathPart(pid)}`),
  setPlanning: (pid: string, body: Partial<Planning>) =>
    jsonFetch<Planning>(`/api/manage/planning/${pathPart(pid)}`, {
      method: "PUT",
      body: jsonBody(body),
    }),
  // 크레딧 풀·그룹 한도(워크스페이스 단위) — 대시보드 카드(권한별 범위는 서버가 정함)·설정 창(전역 PM)
  creditPlan: (workspaceId: string) =>
    jsonFetch<CreditPlanView>(withQuery("/api/manage/credit-plan", { workspace_id: workspaceId })),
  creditPlanSettings: (workspaceId: string) =>
    jsonFetch<CreditPlanSettings>(`/api/manage/credit-plan/${pathPart(workspaceId)}/settings`).then(withKnownUse),
  saveCreditPlan: (workspaceId: string, body: CreditPlanSaveBody) =>
    jsonFetch<CreditPlanSettings>(`/api/manage/credit-plan/${pathPart(workspaceId)}`, {
      method: "PUT",
      body: jsonBody(body),
    }).then(withKnownUse),
  // 추가 크레딧 한 건(용도 포함) — 구서버는 404. settings 의 topup_use_version 이 있을 때만 부른다.
  saveTopup: (workspaceId: string, body: TopupSaveBody) =>
    jsonFetch<CreditPlanSettings>(`/api/manage/credit-plan/${pathPart(workspaceId)}/topups`, {
      method: "POST",
      body: jsonBody(body),
    }).then(withKnownUse),
  saveReceipt: (workspaceId: string, body: ReceiptSaveBody) =>
    jsonFetch<CreditPlanSettings>(`/api/manage/credit-plan/${pathPart(workspaceId)}/receipts`, {
      method: "POST", body: jsonBody(body),
    }).then(withKnownUse),
  // 워크스페이스 콘솔(서브스페이스 — 대시보드의 워크스페이스 판) — 메인·서브 표식과 조율 개요. 구서버는 404.
  consoleOverview: () => jsonFetch<ConsoleOverview>("/api/manage/console/overview"),
  syncHfRoster: (workspaceId: string, body: HfSyncBody) =>
    jsonFetch<HfSyncResult>(`/api/manage/console/workspaces/${pathPart(workspaceId)}/hf-sync`, {
      method: "POST", body: jsonBody(body),
    }),
  consoleLink: (workspaceId: string) =>
    jsonFetch<{ workspace_id: string; changed: boolean }>("/api/manage/console/workspaces", {
      method: "POST", body: jsonBody({ workspace_id: workspaceId }),
    }),
  consoleArchive: (workspaceId: string, archived: boolean) =>
    jsonFetch<{ workspace_id: string; changed: boolean }>(`/api/manage/console/workspaces/${pathPart(workspaceId)}`, {
      method: "PATCH", body: jsonBody({ archived }),
    }),
  consoleSetStatus: (workspaceId: string, status: "active" | "inactive" | "done") =>
    jsonFetch<{ workspace_id: string; changed: boolean }>(`/api/manage/console/workspaces/${pathPart(workspaceId)}`, {
      method: "PATCH", body: jsonBody({ status }),
    }),
  consoleAllocBase: (credits: number | null, day: string | null) =>
    jsonFetch<{ credits: number | null; day: string | null }>("/api/manage/console/allocation-base", {
      method: "PUT", body: jsonBody({ credits, day }),
    }),
  consoleSetMain: (workspaceId: string) =>
    jsonFetch<{ workspace_id: string; changed: boolean }>("/api/manage/console/main", {
      method: "PUT", body: jsonBody({ workspace_id: workspaceId }),
    }),
  // 본인 그룹이 쓸 수 있는 모델(생성 창·캔버스 모델 노드가 모델 목록을 거를 때) — 매니저도 본인 이메일 기준. 구서버는 404.
  // 관리 표 — 계정 한 줄에 등급·그룹·프로젝트 참여·보고된 사실(서버 조인). 구서버는 404.
  memberTable: (workspaceId?: string, receipts = false) =>
    jsonFetch<MemberTableData>(withQuery("/api/manage/member-table", { workspace_id: workspaceId, receipts: receipts ? 1 : undefined }))
      .then((table) => (table.credit ? { ...table, credit: withKnownUse(table.credit) } : table)),
  creditPlanMyModels: (workspaceId: string) =>
    jsonFetch<MyModelPolicy>(withQuery("/api/manage/credit-plan/my-models", { workspace_id: workspaceId })),
  // 작업의 파생 기간은 컷에서 한국 날짜로 다시 센다(withKstDerived — 옛 서버의 UTC 날짜를 쓰지 않는다).
  listTasks: (projectId: string, workspaceId?: string, includeArchived = false) =>
    jsonFetch<Task[]>(withQuery("/api/manage/tasks", {
      project_id: projectId,
      workspace_id: workspaceId,
      include_archived: includeArchived || undefined,
    })).then((tasks) => tasks.map(withKstDerived)),
  // 여러 프로젝트 작업을 배치 조회한다. 500개를 넘으면 서버 상한에 맞춰 순차 분할하며,
  // 한 조각이라도 실패하면 불완전한 목록을 정상 결과로 돌려주지 않는다.
  listTasksBatch: async (projectIds: string[], workspaceId?: string, includeArchived = false) => {
    const result: Record<string, Task[]> = {};
    for (const projectChunk of chunked([...new Set(projectIds)])) {
      Object.assign(
        result,
        await jsonFetch<Record<string, Task[]>>(
          withQuery("/api/manage/tasks-batch", {
            project_id: projectChunk,
            workspace_id: workspaceId,
            include_archived: includeArchived || undefined,
          }),
        ),
      );
    }
    for (const pid of Object.keys(result)) result[pid] = result[pid].map(withKstDerived);
    return result;
  },
  // expected_description = 설명 편집을 시작할 때의 글(서버가 지금 글과 다르면 409 task_edit_conflict — 50회차). 옛 서버는 무시한다.
  updateTask: (tid: string, body: Partial<Task> & { expected_description?: string }) =>
    jsonFetch<Task>(`/api/manage/tasks/${pathPart(tid)}`, {
      method: "PATCH",
      body: jsonBody(body),
    }).then(withKstDerived),
  deleteTask: (tid: string) =>
    jsonFetch<{ ok: boolean }>(`/api/manage/tasks/${pathPart(tid)}`, {
      method: "DELETE",
    }),
  // 순서 저장 = 보드 전체 순서 스냅샷(위치가 곧 순서). 원자성이 계약이라 청크 분할하지 않는다.
  // 이중 페이로드: 신서버는 ordered_task_ids 를, 스냅샷 계약을 모르는 구배치 서버는 items(같은
  // 내용의 전체 목록)를 읽는다 — 어느 쪽이 받아도 "전체 상태 저장"이라 latest-merge 큐와 안전.
  // 라우트 자체가 없는 최구형(404/405)만 단건 PATCH 폴백.
  updateTaskOrderSnapshot: async (orderedTaskIds: string[]) => {
    const items = orderedTaskIds.map((task_id, index) => ({ task_id, sort_order: index * 10 }));
    try {
      return await jsonFetch<{ ok: boolean; count: number }>("/api/manage/tasks-batch/order", {
        method: "PATCH",
        body: jsonBody({ ordered_task_ids: orderedTaskIds, items }),
      });
    } catch (error) {
      if (!isLegacyServer(error)) throw error;
      warnLegacyBatchOnce();
      let count = 0;
      for (const item of items) {
        await manageApi.updateTask(item.task_id, { sort_order: item.sort_order });
        count += 1;
      }
      return { ok: true, count };
    }
  },
  deleteTasksBatch: async (taskIds: string[]) => {
    let count = 0;
    for (const chunk of chunked(taskIds)) {
      try {
        const res = await jsonFetch<{ ok: boolean; count: number }>("/api/manage/tasks-batch/delete", {
          method: "POST",
          body: jsonBody({ task_ids: chunk }),
        });
        count += res.count;
      } catch (error) {
        if (!isLegacyServer(error)) throw error;
        warnLegacyBatchOnce();
        for (const tid of chunk) {
          try {
            await manageApi.deleteTask(tid);
            count += 1;
          } catch (itemError) {
            // 이미 삭제된 작업(404)은 배치 삭제의 '있는 것만 지움' 의미와 동일하게 건너뛴다.
            if (!isHttpStatus(itemError, 404)) throw itemError;
          }
        }
      }
    }
    return { ok: true, count };
  },
  linkGenerations: (tid: string, genIds: string[]) =>
    jsonFetch<{ linked: number }>(`/api/manage/tasks/${pathPart(tid)}/generations`, {
      method: "POST",
      body: jsonBody({ gen_ids: genIds }),
    }),
  unlinkGeneration: (tid: string, genId: string) =>
    jsonFetch<{ ok: boolean }>(
      `/api/manage/tasks/${pathPart(tid)}/generations/${pathPart(genId)}`,
      { method: "DELETE" },
    ),
  // 팀 전체 집계(manage-T4) — 서버 manage_hub.db 를 읽어 매니저 대시보드에 낸다.
  teamOverview: (f: TeamFilters = {}) =>
    jsonFetch<TeamOverview>(
      withQuery("/api/manage/team-overview", {
        date_from: f.dateFrom,
        date_to: f.dateTo,
        time_from: f.timeFrom,
        time_to: f.timeTo,
        project_id: f.projectId,
        creator_uid: f.creatorUid,
        workspace_id: f.workspaceId,
        model: f.model,
        group_id: f.groupId,
        account_email: f.accountEmail,
      }),
    ),
  teamTimeseries: (bucket: "minute" | "hour" | "day" | "week" | "month" = "day", f: TeamFilters = {}) =>
    jsonFetch<{ buckets: TeamBucket[]; credit_basis?: TeamCreditBasis }>(
      withQuery("/api/manage/team-timeseries", {
        bucket,
        credit_period: f.creditPeriod,
        date_from: f.dateFrom,
        date_to: f.dateTo,
        time_from: f.timeFrom,
        time_to: f.timeTo,
        project_id: f.projectId,
        creator_uid: f.creatorUid,
        workspace_id: f.workspaceId,
        model: f.model,
        group_id: f.groupId,
        account_email: f.accountEmail,
      }),
    ),
  usageExport: (f: TeamFilters = {}) =>
    jsonFetch<{ rows: TeamUsageExportRow[]; credit_basis?: TeamCreditBasis }>(
      withQuery("/api/manage/usage-export", {
        date_from: f.dateFrom,
        date_to: f.dateTo,
        time_from: f.timeFrom,
        time_to: f.timeTo,
        project_id: f.projectId,
        creator_uid: f.creatorUid,
        workspace_id: f.workspaceId,
        model: f.model,
        group_id: f.groupId,
        account_email: f.accountEmail,
      }),
    ),
  // 프로젝트 상세 보고서 — 생성물 1건 = 1행(프로젝트·폴더·작성자·크레딧·소요시간). HF 호환 usageExport 와 별도.
  usageDetailExport: (f: TeamFilters = {}) =>
    jsonFetch<{ rows: TeamUsageDetailRow[] }>(
      withQuery("/api/manage/usage-detail-export", {
        include_hf: 1,
        date_from: f.dateFrom,
        date_to: f.dateTo,
        time_from: f.timeFrom,
        time_to: f.timeTo,
        project_id: f.projectId,
        creator_uid: f.creatorUid,
        workspace_id: f.workspaceId,
        model: f.model,
        group_id: f.groupId,
        account_email: f.accountEmail,
      }),
    ),
  // 완료본 렌더폴더 저장 — 완료 작업의 최종본만 물리 저장(멱등). saved/skipped/errors 반환.
  //  folderPath 를 주면 그 폴더(하위 포함)의 저장 대상만(폴더 우클릭 '최종 경로로 저장'). 없으면 프로젝트 전체.
  //  kind: final(기본 — 최종본) · shared(공유 중·최종 아님 → 컷 폴더의 shared/) · update(프로젝트 최종만).
  previewEditFinal: (project_id: string, folder_path: string, timeline_id?: string) =>
    jsonFetch<EditPreview>("/api/resolve/edit-final/preview", {
      method: "POST", body: jsonBody({ project_id, folder_path, timeline_id }),
    }),
  saveEditFinal: (project_id: string, folder_path: string, view: EditPreview, keys: string[], releases: string[] = []) =>
    jsonFetch<{ results: EditResult[]; edit_session?: string; release_warning?: string }>("/api/resolve/edit-final", {
      method: "POST",
      body: jsonBody({
        project_id, folder_path, timeline_id: view.timeline_id, resolve_project_id: view.resolve_project_id,
        release: Object.fromEntries((view.releases ?? []).filter(item => releases.includes(item.key)).map(item => [item.key, item.proof])),
        preview: view.preview, keys, proofs: Object.fromEntries(view.items.map(item => [item.key, item.proof])),
      }),
    }),
  // 이 프로젝트에서 할 수 있는 저장 — 서버가 판정한다. 옛 서버는 permissions 칸이 없다.
  savePermissions: (projectId: string) =>
    jsonFetch<Pick<SaveFinalsStatus, "permissions"> & { targets?: unknown }>(
      withQuery("/api/manage/save-finals/targets", { project_id: projectId, permissions_only: "true" }),
    ),
  saveFinals: (projectId: string, folderPath?: string, kind?: SaveFinalsKind | "update",
    selection?: { keys: string[]; edit_session: string }) =>
    jsonFetch<SaveFinalsResult>(
      withQuery("/api/manage/save-finals", {
        project_id: projectId,
        ...(folderPath ? { folder_path: folderPath } : {}),
        ...(kind ? { kind } : {}),
      }),
      { method: "POST", ...(selection ? { body: jsonBody(selection) } : {}) },
    ),
  // 비교 — 프로젝트 최종 vs 이 PC 의 렌더 폴더. 읽기만 한다.
  saveFinalsCompare: (projectId: string) =>
    jsonFetch<SaveFinalsCompare>(withQuery("/api/manage/save-finals/compare", { project_id: projectId })),
  // 미러 — 없는 것을 저장하고, 폴더에만 남은 우리 파일을 격리 폴더로 옮긴다. confirm = 사용자가 확인 창에서 본 목록(서버는 그 교집합만 옮긴다).
  // 저장 진행률·취소 — 저장이 이 PC 에서 돌므로 둘 다 로컬 전용 경로다(구서버는 404 → 화면이 진행률만 감춘다).
  saveFinalsProgress: (projectId: string) =>
    // 1초마다 다시 묻는 조회다 — 답 없는 하나가 뒤의 조회를 모두 막지 않게 끊는다
    withRequestTimeout((signal) => jsonFetch<{ progress: SaveFinalsProgress | null }>(
      withQuery("/api/manage/save-finals/progress", { project_id: projectId }), { signal },
    ), 10_000, "저장 진행률을 받지 못했습니다"),
  saveFinalsCancel: (projectId: string, run: number) =>
    jsonFetch<{ ok: boolean; reason?: string }>(
      withQuery("/api/manage/save-finals/cancel", { project_id: projectId }),
      { method: "POST", body: jsonBody({ run }) },
    ),
  saveFinalsMirror: (projectId: string, confirm: { folder_path: string; filename: string }[], allowMany = false) =>
    jsonFetch<SaveFinalsResult>(withQuery("/api/manage/save-finals/mirror", { project_id: projectId }), {
      method: "POST",
      body: jsonBody({ confirm, allow_many: allowMany }),
    }),
  // 저장 대상 미리보기 + 이력(읽기 전용, 다운로드 없음).
  revealSavedFinal: (projectId: string, genId: string) =>
    jsonFetch<{ ok: boolean }>("/api/manage/save-finals/reveal", {
      method: "POST", body: jsonBody({ project_id: projectId, gen_id: genId }),
    }),
  saveFinalsStatus: (projectId: string) =>
    jsonFetch<SaveFinalsStatus>(withQuery("/api/manage/save-finals", { project_id: projectId })),
};

/** 사용량 조회의 **공통 필터** — 상단 통계·차트·CSV 가 같은 값을 쓴다(2026-09-23).
 *  종전엔 기간·시각을 차트만 보내고 다른 패널은 전 기간이라, 화면의 숫자와 내려받은 CSV 가 달랐다. */
export interface TeamFilters {
  creditPeriod?: "day" | "week" | "month";
  dateFrom?: string;
  dateTo?: string;
  timeFrom?: string;
  timeTo?: string;
  projectId?: string;
  creatorUid?: string;
  workspaceId?: string;
  model?: string;
  groupId?: string;       // 그룹 축 드릴 — workspaceId 와 함께일 때만(서버가 그룹 소유를 확인한다)
  accountEmail?: string;  // 사람 축 드릴 — 크레딧 몫·그룹과 같은 키
}

export interface TeamTotals {
  outside_credits?: number;
  count: number;
  credits: number;
  elapsed_seconds: number;
  estimated_count: number; // 실제크레딧 미매칭(견적으로 대체된) 건수
  final_count: number;
  shared_count?: number; // 팩트 is_shared 합(12-16 서버부터) — 없으면 옛 서버
  workers: number;
  projects: number;
  models: number;
  features: number;
}

export interface TeamModelRow {
  outside_credits?: number;
  model: string;
  count: number;
  credits: number;
  elapsed_seconds?: number;
  final_count: number;
}

export interface TeamOutputTypeRow {
  output_type: string;
  count: number;
  credits: number;
}

export interface TeamOutputModelRow extends TeamOutputTypeRow {
  model: string;
}

export interface TeamUsageExportRow {
  date: string;
  user_email: string | null;
  user_id: string | null;
  model: string;
  credits_used: number;
  jobs: number;
}

export interface TeamUsageDetailRow {
  date: string | null; // 생성일 없는 행(날짜 없는 tombstone)도 실린다 — 합계 대조용
  created_local: string | null;
  user_email: string | null;
  user_id: string | null;
  user_name: string | null;
  workspace_name: string | null;
  project_id: string | null;
  project_name: string | null;
  folder_path: string | null;
  model: string;
  output_type: string | null;
  status: string | null;
  credits: number | null;
  credit_basis: "real" | "est" | "unknown" | null;
  hf_source?: "mv" | "web" | "claude_code" | "mcp" | "charge" | "other";
  hf_charged?: number | null;
  hf_refunded?: number | null;
  hf_net?: number | null;
  hf_basis?: "applied" | "pending" | "not_found" | "unavailable" | "duplicate";
  elapsed_seconds: number | null;
  duration_seconds?: number | null;
  result_count?: number | null;
  started_local: string | null;
  completed_local: string | null;
  is_final: number | null;
  is_shared: number | null;
  is_deleted: number | null;
  job_id: string | null;
}

export interface TeamWorkerModelRow extends TeamModelRow {
  creator_uid: string | null;
}

export interface TeamProjectModelRow extends TeamModelRow {
  project_id: string | null;
}

/** 폴더에서 공유·최종으로 고른 것의 모델별 수 */
export interface PickedModelRow {
  model: string;
  final_count: number;
  shared_count: number;
}

export interface FolderEfficiencyRow {
  project_id: string | null;
  project_name: string | null;
  folder_path: string;
  models?: PickedModelRow[]; // 구서버는 없음
  episode?: string | null;
  scene?: string | null;
  count: number;
  final_count: number;
  shared_count?: number;
  credits: number;
  yield_percent?: number;
  final_rate_tenths: number;
  attempts_per_final: number | null;
}

/** 사람 × 프로젝트 × 폴더 — 경로는 다듬지 않은 값(없으면 '(폴더 미지정)') */
export interface WorkerFolderRow {
  creator_uid: string | null;
  project_id: string | null;
  folder_path: string;
  count: number;
  final_count: number;
  shared_count: number;
  credits: number;
}

export interface TeamWorkerRow {
  creator_uid: string | null;
  creator_name: string | null;
  count: number;
  credits: number;
  elapsed_seconds: number;
  final_count: number;
  shared_count?: number;
}

export interface TeamProjectRow {
  project_id: string | null;
  project_name: string | null;
  count: number;
  credits: number;
  elapsed_seconds: number;
  final_count: number;
  shared_count?: number;
}

export interface TeamMatrixCell {
  creator_uid: string | null;
  creator_name: string | null;
  project_id: string | null;
  project_name: string | null;
  count: number;
  credits: number;
}

export type TeamCreditBasis = "api" | "facts" | "mixed";

export interface TeamOverview {
  credit_basis?: TeamCreditBasis;
  totals: TeamTotals;
  by_worker: TeamWorkerRow[];
  by_project: TeamProjectRow[];
  by_model: TeamModelRow[];
  by_output_type?: TeamOutputTypeRow[];
  output_models?: TeamOutputModelRow[];
  worker_models: TeamWorkerModelRow[];
  project_models: TeamProjectModelRow[];
  folder_efficiency: FolderEfficiencyRow[];
  worker_folders?: WorkerFolderRow[]; // 구서버는 없음
  matrix: TeamMatrixCell[];
  usage_scope?: "all" | "mine"; // 서버가 강제한 범위 — mine=일반 멤버(내 기록만). 구서버는 없음(read_all 전용).
  // 거래 원장 — 실제로 오간 크레딧. ★생성물 집계(totals)와 **더하면 안 된다**(이중 집계):
  // 조직 순사용에는 이미 환불이 반영된다.
  // null = 이 범위에서는 줄 수 없음(프로젝트·작업자·모델 드릴 — 원장은 그 축을 모른다).
  // 없음(undefined) = 이 필드를 모르는 구서버.
  ledger?: LedgerTotals | null;
}

export interface LedgerTotals {
  spend: number;
  refund: number;
  net: number; // 사용 − 환불. 지출 없이 환불만 있는 달이 있어 **음수일 수 있다**.
  spend_count: number;
  refund_count: number;
  other?: Record<string, number>; // spend/refund 밖의 action(예: grant). 실측 970건엔 0건이었다.
  // 공간을 골랐을 때만. ★이 금액이 그 공간 것이라는 뜻이 아니라, **공간을 몰라 위 합계에
  // 넣지 못한** 거래다(옛 에이전트가 올린 행).
  unknown_workspace?: { spend: number; refund: number; count: number };
}

export interface TeamBucket {
  models?: { model: string; count: number; credits: number }[]; // 구서버는 없음
  outside_credits?: number;
  bucket: string;
  count: number;
  credits: number;
  elapsed_seconds: number;
}

// 지금 이 프로젝트의 저장이 어디까지 갔나. 저장은 프로젝트당 한 번만 돌아서 작업 id 가 없다.
// `run` = 실행 세대 — 취소할 때 같이 보내 끝난 저장의 취소가 다음 저장을 죽이지 않게 한다.
export interface SaveFinalsProgress {
  run: number;
  kind: string;
  total: number;
  done: number;
  saved: number;
  skipped: number;
  failed: number;
  running: boolean;
  cancelled: boolean;
  started_at: number;
  ended_at: number | null;
}

export interface SaveFinalsResult {
  saved: number;
  skipped: number;
  errors: { gen_id: string; reason: string }[];
  // 미러만: 격리 폴더로 옮긴 파일 · 방금 쓰여서 안 옮긴 수 · 격리 폴더(렌더 폴더 아래 경로)
  moved?: { folder_path: string; filename: string }[];
  skipped_recent?: number;
  quarantine?: string | null;
  cancelled?: boolean; // 취소로 멈췄다 — 저장한 것은 그대로다(다시 누르면 이어서)
}

export type SaveFinalsKind = "final" | "shared";

export interface EditPreview {
  preview: string;
  resolve_project_id: string;
  timeline_id: string;
  timelines: { id: string; name: string }[];
  items: { key: string; proof: string; filename: string; folder_path: string; compound: boolean }[];
  releases?: { key: string; proof: string; filename: string; folder_path: string }[];
  final_folders?: string[];
  release_warning?: string;
  already: number;
  excluded: number;
  outside: number;
  unknown: number;
  nested: number;
  other_project: number;
}

export type EditResult = { key: string; filename?: string; release?: boolean; status: "released" | "stale" | "changed" | "skipped" | "failed" | "unknown" | "not_run" };

export interface SaveFinalsTarget {
  job_id?: string | null;
  gen_id: string;
  kind?: SaveFinalsKind; // 구백엔드는 없음(= final)
  folder_path: string | null;
  filename: string; // 실제로 저장된 이름. 아직 저장 전이면 "" — 번호 이름(e020_c0010_share_001)은 저장할 때 정해진다
  media_type?: string | null; // 이름이 없을 때의 종류 표시용 — 구백엔드는 없음
  saved: boolean; // 현재 목적지에 저장한 대장 기록
  exists?: boolean | null; // 저장 기록이 있는 경우의 확인 결과. null=확인 못 함
  missing?: boolean; // 폴더 목록에서 누락이 확인된 경우만
  saved_at?: string | null; // 저장 대장의 저장 시각(UTC) — 구백엔드는 없음
  reason: string | null; // null=저장 가능, 값 있으면 저장 불가 사유
}

export interface SaveFinalsCompareItem {
  gen_id: string;
  kind: SaveFinalsKind;
  folder_path: string; // 렌더 폴더 아래 저장 폴더(공유본은 …/shared)
  filename: string; // 새로 저장할 것은 "" 일 수 있다(번호 이름은 저장할 때 정해진다)
  reason?: string;
}

export interface SaveFinalsCompare {
  final_only?: boolean;
  shared_supported: boolean;
  to_add: SaveFinalsCompareItem[]; // 프로그램에는 있는데 폴더에 없다
  extra: SaveFinalsCompareItem[]; // 폴더에만 남은 우리 파일(이름 규칙 + 각인 일치)
  blocked: SaveFinalsCompareItem[]; // 저장 불가(사유)
  same: number;
  unknown: number; // 모르는 파일 — 세기만 하고 건드리지 않는다
  cleanup_blocked?: string | null; // 정리를 하지 않는 이유(같은 렌더 폴더를 다른 프로젝트도 씀) — 있으면 extra 는 언제나 비어 있다
}

export interface SaveFinalsHistory {
  gen_id: string;
  dest_path: string;
  exported_at: string;
  exists?: boolean | null; // true=확인됨, false=없음, null/생략=확인 못 함
}

export interface SaveFinalsStatus {
  permissions?: { manage: boolean; final: boolean; edit: boolean } | null;
  edit_supported?: boolean;
  edit_error?: string | null;
  render_path: string;
  error: string | null;
  // 위임 모드에서 공유 서버가 구버전(targets API 없음)이라 대상 판정이 불가한 상태 —
  // 0건으로 오인되지 않게 UI 가 "서버 업데이트 필요"를 표시한다(구백엔드 응답엔 필드 자체가 없음).
  server_outdated?: boolean;
  login_required?: boolean;
  // 공유 저장을 쓸 수 있나 — 공유 서버가 구버전이면 false(최종 저장은 그대로 된다). 구백엔드 응답엔 필드가 없다.
  shared_supported?: boolean;
  shared_error?: string | null; // 구버전이 아닌 이유로 공유 목록을 못 읽었을 때
  targets: SaveFinalsTarget[];
  history: SaveFinalsHistory[];
  history_remaining?: number; // 지난 기록 상한을 넘어서 응답에 싣지 않은 건수
}
