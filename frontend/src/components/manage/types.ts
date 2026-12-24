// PM 대시보드(매니징먼트) 타입 — 분리형 모듈. 공용 types.ts 와 분리해 제거 용이.
import { DRAG_TYPES } from "../../lib/dragTypes";
import { getLang } from "../../lib/i18n";
import type { ConsoleLimit } from "../../lib/workspaceConsole";

export interface Planning {
  project_id?: string;
  revision?: number;
  updated_by?: string | null;
  updated_at?: string | null;
  status?: string | null; // active | done | hold
  start_date?: string | null;
  due_date?: string | null;
  budget_credits?: number | null;
  budget_period?: "day" | "week" | "month" | null;
  archive_after_days?: number | null;
  note?: string | null;
}

export interface TypeCounts {
  image: number;
  video: number;
  "3d": number;
  audio: number;
}

export interface Workspace {
  id: string;
  name: string;
  credits: number | null;
  plan_type?: string | null;
  user_role?: string | null;
}

interface UsageDuration {
  duration_seconds?: number | null;
  shared_duration_seconds?: number | null;
}

export interface ProjectModelUsage extends UsageDuration {
  model: string;
  count: number;
  credits: number;
  final_count: number;
  elapsed_seconds?: number;
  // 공유·최종 칸(2026-12-16) — 팩트 is_shared/is_final 기준. 옛 서버는 없음 → 화면 '—'
  shared_count?: number;
  shared_credits?: number;
  final_credits?: number;
  output_type?: string | null; // image 면 '장', 그 밖은 '개'
}

export interface ProjectCreatorUsage {
  uid: string;
  name: string;
  count: number;
  credits: number;
  final_count: number;
  shared_count?: number;
}

export interface ProjectFolderUsage extends UsageDuration {
  folder_path: string;
  count: number;
  final_count: number;
  credits: number;
  shared_count?: number;
  shared_credits?: number;
  final_credits?: number;
  elapsed_seconds: number;
  created_start?: string | null;
  created_end?: string | null;
  models: ProjectModelUsage[];
  members: ProjectCreatorUsage[];
}

export interface ManageProject {
  pid: string | null;
  name: string;
  gen_count: number;
  done_count: number;
  shared_count: number; // 게시(공유)된 생성물 수
  final_count: number; // 완료(최종선택·골드) 생성물 수
  real_credits: number;
  credits: number; // COALESCE(실제, 견적)
  workspace_moved?: boolean; // 다른 워크스페이스로 이동한 프로젝트의 과거 기록 행(구서버는 미제공)
  budget_used_credits?: number; // 설정된 일/주/월의 현재 기간 사용량(구서버는 미제공)
  console_limit?: ConsoleLimit | null; // 서브스페이스 서브 프로젝트의 크레딧(있으면 프로젝트 예산 대신 표시, 설계 §13)
  models?: ProjectModelUsage[]; // 프로젝트 전체 모델별 생성·크레딧·최종 집계
  budget_models?: ProjectModelUsage[]; // 현재 예산 주기의 모델별 사용 집계
  folders?: ProjectFolderUsage[]; // 등록 폴더+실제 생성물을 합친 시퀀스별 집계
  metric_count: number;
  elapsed_total: number;
  // 크레딧 커버리지(팩트 원천, 2026-09-09) — 실제/견적/미상 건수. 미상=크레딧을 모르는 생성물(0원 아님). 구서버는 없음.
  credit_real_count?: number;
  credit_est_count?: number;
  credit_unknown_count?: number;
  planning?: Planning | null;
  types?: TypeCounts;
  video_seconds?: number;
}

export interface ManageWorker {
  uid: string | null;
  name: string;
  gen_count: number;
  credits: number;
  elapsed_total: number;
}

export interface ManageTotals {
  gen_count: number;
  done_count: number;
  credits: number;
  real_credits: number;
  elapsed_total: number;
  metric_count: number;
  types?: TypeCounts;
  video_seconds?: number;
  spend_credits?: number;
  refund_credits?: number;
  grant_credits?: number;
  net_credits?: number;
}

// 사용량 출처 — facts=텔레메트리 팩트(팀 기록 장부: 삭제분 포함). 구서버는 필드 없음(라이브러리 집계).
export type UsageSource = "facts" | "content";
// 열람 범위 — all=매니저(팀 전체) · mine=일반 멤버(내 작업만, Jay 2026-09-10 두 번째 결정).
// mine_plus_shared 는 같은 날 아침의 중간 규칙 — 구서버 호환 문구용으로만 남긴다.
export type UsageScope = "all" | "mine" | "mine_plus_shared";

export interface ManageSummary {
  projects: ManageProject[];
  workers: ManageWorker[];
  totals: ManageTotals;
  workspaces?: Workspace[];
  usage_source?: UsageSource;
  usage_scope?: UsageScope;
}

// 드래그 dataTransfer 키 — 생성물(컷)을 작업에 드롭 연결
export const GEN_MIME = DRAG_TYPES.generation;
// 보드 카드 상태 이동 드래그 키
export const TASK_MIME = DRAG_TYPES.task;

// 작업 상태(보드 열·테이블 셀 공유 단일 소스).
// group: 보드를 큰 묶음(할 일/진행 중/완료)으로 띠 구분. color: 상태 칩·열 헤더 색.
export interface StatusDef {
  v: string;
  ko: string; // 한글 라벨
  en: string; // 영문 라벨
  color: string;
  group: string;
}
export const STATUSES: StatusDef[] = [
  { v: "not_started", ko: "시작 전", en: "Not started", color: "#9aa0a6", group: "할 일" },
  { v: "pending", ko: "대기", en: "Pending", color: "#c2557a", group: "진행 중" },
  { v: "in_progress", ko: "진행", en: "In progress", color: "#3b7bd4", group: "진행 중" },
  { v: "hold", ko: "보류", en: "On hold", color: "#c9384a", group: "진행 중" },
  { v: "publish", ko: "게시", en: "Publish", color: "#3f9d6b", group: "진행 중" },
  { v: "done", ko: "완료", en: "Done", color: "#c79320", group: "완료" },
  { v: "omit", ko: "생략", en: "Omit", color: "#787c82", group: "완료" },
];
export function statusDef(v?: string | null): StatusDef | undefined {
  return STATUSES.find((s) => s.v === v);
}
// 선택 언어 하나만 표시(병기 아님) — i18n 토글(한글/English)에 따름.
export function statusText(s: StatusDef): string {
  return getLang() === "en" ? s.en : s.ko;
}
export function statusLabel(v?: string | null): string {
  const d = statusDef(v);
  return d ? statusText(d) : v || "—";
}
export function statusColor(v?: string | null): string {
  return statusDef(v)?.color ?? "#787c82";
}
// 작업 테이블에서는 생성물의 실제 흐름이 바로 읽히도록 상태를 생성·보류·공유·완료로 표현한다.
const WORK_ACTIVITY_STATUS_LABELS: Record<string, string> = {
  not_started: "시작 전",
  pending: "대기",
  in_progress: "생성",
  hold: "보류",
  publish: "공유",
  done: "완료",
  omit: "생략",
};
export function workActivityStatusLabel(v?: string | null): string {
  return (v && WORK_ACTIVITY_STATUS_LABELS[v]) || statusLabel(v);
}
// '시작 전'은 수동 작업·생성물 없는 계획 작업에 의미가 있어 테이블·드롭다운·필터에 노출한다.
// (폴더 자동 작업은 생성물이 있으면 백엔드가 진행 이상으로 파생하므로 자연히 안 걸린다.)
// 'pending'(대기)만 현재 워크플로에서 미사용이라 숨김. 보드/테이블/필터 단일 소스.
export const HIDDEN_STATUSES = new Set(["pending"]);
export const SELECTABLE_STATUSES = STATUSES.filter((s) => !HIDDEN_STATUSES.has(s.v));

// 작업탭 노션식 필터 — 다중선택 칩 5종 + 자유 검색. 전부 클라이언트에서 적용(백엔드 무관).
export type WorkFilterField = "project" | "episode" | "sequence" | "status" | "creator" | "model";
export const WORK_FILTER_FIELDS: WorkFilterField[] = [
  "project",
  "episode",
  "sequence",
  "status",
  "creator",
  "model",
];
export const WORK_FILTER_LABELS: Record<WorkFilterField, string> = {
  project: "프로젝트",
  episode: "에피소드",
  sequence: "시퀀스",
  status: "상태",
  creator: "생성자",
  model: "모델",
};
export interface WorkFilters {
  active: WorkFilterField[]; // 추가된 칩(표시 순서 유지)
  values: Record<WorkFilterField, string[]>; // 필드별 선택값(빈 배열=조건 없음, 포함 매칭)
  search: string; // 자유 검색어(에피소드·시퀀스·설명·프로젝트·생성자 대상)
}
export function emptyWorkFilters(): WorkFilters {
  return {
    active: [],
    values: { project: [], episode: [], sequence: [], status: [], creator: [], model: [] },
    search: "",
  };
}

// 보드/테이블 뷰가 공유하는 props(WorkBoard 가 데이터·핸들러 주입)
export interface DescDraft {
  text: string;
  failed: boolean;
  rev: number; // 이 글을 친 편집의 번호 — 저장 응답은 자기 번호의 항목만 고친다(글자가 같아도 옛 응답이 새 편집을 건드리지 않게)
  // 편집을 시작할 때의 서버 글 — 저장에 같이 보내 그사이 다른 사람이 바꿨으면 서버가 409 로 거절한다(50회차). 충돌하면 최신 글로
  //  바뀐다 — 안내를 본 뒤의 [다시 저장]은 일부러 덮는 것이다.
  base?: string;
}

// 설명 칸들이 같이 보는 보관함(작업 id 별) — TableView 의 DescCell 주석 ④⑤.
export interface DescDraftStore {
  drafts: Map<string, DescDraft>; // 아직 서버에 없는 글(가장 최근에 친 것)
  flying: Map<string, number>; // 가는 중인 저장 수 — 실패를 먼저 알린 저장은 복구 조회가 끝날 때까지 WorkBoard(onPatch)가 대신 센다
  stale: Set<string>; // 목록 값을 믿을 수 없는 작업 — 저장을 보낸 뒤, 가는 중인 저장이 없는 채로 목록이 새로 올 때까지
  sending: Map<string, number>; // 가는 중인 가장 최근 저장의 편집 번호 — 같은 글을 다른 칸이 또 보내지 않는다
  listeners: Set<(taskId: string) => void>; // drafts 가 바뀌면 그 작업의 칸들에게 알린다(내용이 같은 목록은 다시 그려지지 않는다)
}
export const newDescDraftStore = (): DescDraftStore => ({
  drafts: new Map(),
  flying: new Map(),
  stale: new Set(),
  sending: new Map(),
  listeners: new Set(),
});

export interface WorkViewProps {
  tasks: Task[];
  seqOptions: string[];
  thumb: (
    path?: string | null,
    filePath?: string | null,
    mediaType?: string | null,
  ) => string | undefined;
  disabled: Set<string>; // d 로 비활성화(회색)된 생성물 id — 로컬(localStorage) 기준
  colorMap?: Record<string, string>; // 값 색 라벨 "field::value"->colorKey (프로젝트/시퀀스 등)
  actorUid?: string | null; // 담당자인지 견주는 번호(없으면 myUid)
  myUid?: string | null; // 현재 로그인 uid — '내 작업' 필터·표시용
  readOnly?: boolean; // 과거 워크스페이스 기록 화면 — 모든 변경 동작 차단
  canManage: boolean; // 작업 정보를 바꿀 관리 권한(전역 역할) — 서버 _can_manage_project 와 같은 기준
  // 저장이 끝나면 성공 여부를 알려 준다(알릴 수 없는 곳은 아무것도 돌려주지 않는다) — 설명 칸이 '저장 안 됨'을 표시하는 데 쓴다.
  onPatch: (tid: string, patch: Partial<Task>, expectedDescription?: string) => Promise<boolean> | void;
  // 아직 서버에 없는 설명 글(작업 id → 가장 최근에 친 글, failed = 저장을 시도했다 실패함). 표 밖(WorkBoard)에 둔다 —
  //  보기 전환·검색으로 그 줄이 화면에서 빠졌다 돌아와도 남게.
  descDrafts?: DescDraftStore;
  onLinkGen: (tid: string, genId: string) => void;
  onUnlinkGen: (tid: string, genId: string) => void;
  onOpenFolder?: (task: Task, opener: HTMLButtonElement) => void;
  // 테이블 전용(순서) — 보드/캘린더는 사용 안 함(옵션). 줄 선택·삭제는 2026-11-05 뺐다(Jay B안).
  onReorder?: (draggedId: string, targetId: string) => void;
}

export interface Cut {
  id: string;
  status: string;
  metadata_only?: boolean; // 비공유 작업 기록. 서버 응답에는 미디어 주소가 없다.
  local_gen_id?: string | null; // 본인에게만 제공되는 로컬 미리보기 조회 힌트
  job_id?: string | null;
  preview_state?: "pending" | "ready" | "missing" | "unavailable";
  creator_uid?: string | null;
  creator_name?: string | null;
  model?: string | null; // 모델별 크레딧 호버 집계용
  thumb?: string | null; // 포스터/이미지 경로(비디오는 poster 없으면 null)
  media_type?: string | null; // 'image' | 'video' | ... — 비디오면 <video> 로 렌더
  file_path?: string | null; // 원본 파일 경로(비디오 첫 프레임 표시용)
  is_final?: number | boolean; // 최종(골드)
  is_held?: number | boolean; // 공유 검토 보류(shared && !is_final에서만 유효)
  shared?: number | boolean; // 팀 공유됨
  linked?: number | boolean; // 수동 드래그 링크(✕ 해제 가능). 시퀀스 자동 귀속은 false
  created_at?: string | null; // 생성일 — 캘린더(생성자별 활동) 날짜 배치용
  credits?: number; // 이 컷의 크레딧(참여자별 집계용)
  elapsed?: number; // 이 컷의 생성 소요시간(초) — 개인 작업표 재집계용
  comment_count?: number; // 이 컷의 코멘트 수 — 개인 작업표 재집계용
  comment_unread?: number;
}

export interface TaskPreviewCandidate {
  id: string;
  local_gen_id?: string;
  job_id?: string;
  project_id: string;
  folder_path: string;
  workspace_id: string;
}

export interface TaskPreviewResponse {
  viewer_uid: string | null;
  items: Record<string, {
    local_gen_id: string;
    thumb: string | null;
    file_path: string | null;
    media_type: string | null;
  }>;
}
// 카드 썸네일 노출 한도 — 최종→공유→일반 순(백엔드 정렬)에서 앞 3장.
export const CUT_THUMB_MAX = 3;

export interface Task {
  id: string;
  project_id: string;
  name: string;
  status: string; // not_started|pending|in_progress|hold|publish|retake|omit|done
  start_date?: string | null;
  due_date?: string | null;
  sort_order?: number | null;
  note?: string | null;
  sequence?: string | null; // 전역 태그명 또는 폴더 2단계(자동 작업)
  description?: string | null;
  folder_path?: string | null; // 렌더 루트 상대 경로(예 ep001/c0010) — 폴더 자동 작업
  source_kind?: "manual" | "generation" | string;
  source_last_seen_at?: string | null;
  archived?: number | boolean;
  workspace_scope?: "team" | "personal" | "unknown" | string;
  workspace_id?: string | null;
  workspace_name?: string | null;
  workspace_origin?: "snapshot" | "generation" | "unknown" | string;
  workspace_unresolved?: boolean;
  workspace_historical?: boolean;
  project_name?: string | null; // 소속 프로젝트명(전체 프로젝트 병합 뷰에서 프론트가 부착)
  created_at: string;
  // 파생(연결 생성물에서)
  gen_count?: number;
  derived_date?: string | null; // 마감/시작일 없을 때 캘린더가 쓰는 폴백(연결 컷 최초 생성일)
  derived_start?: string | null; // 연결 컷 최초 생성일(YYYY-MM-DD) — 직접 정하지 않았으면 시작일로
  derived_due?: string | null; // 연결 컷 최종 생성일(YYYY-MM-DD) — 직접 정하지 않았으면 마감일로
  cuts?: Cut[];
  creators?: string[]; // 실제 생성자(연결 컷 파생)
  assigned_creators?: { uid: string; name?: string | null }[]; // 배정된 담당자 — 자기 작업의 설명·상태를 고칠 수 있다
  credits?: number;
  elapsed?: number;
  comment_count?: number;
  comment_unread?: number;
}

export function taskIsReadOnly(task: Task, viewReadOnly = false): boolean {
  return viewReadOnly || !!task.workspace_historical || !!task.workspace_unresolved;
}

/** 이 작업에서 할 수 있는 것 — manage: 순서·시퀀스·마감일·생성물 연결, progress: 설명·상태(배정된 담당자도).
 *  서버 patch_task 와 같은 기준이다(Jay 2026-12-22: 프로젝트 역할은 작업 정보를 못 바꾼다). */
export function taskAccess(task: Task, view: Pick<WorkViewProps, "readOnly" | "canManage" | "myUid" | "actorUid">) {
  const open = !taskIsReadOnly(task, view.readOnly);
  const uid = view.actorUid || view.myUid;
  const assigned = !!uid && !!task.assigned_creators?.some((person) => person.uid === uid);
  return { manage: open && view.canManage, progress: open && (view.canManage || assigned) };
}
