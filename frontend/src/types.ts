// 백엔드 API 응답 타입 (backend/app/models.py 와 1:1)
import type { AssetReferenceIdentity } from "./shared/contracts/assets";
import type { BalanceMeta, BalancePartialTotals } from "./shared/contracts/hfBalance";

export type MediaType = "image" | "video" | "audio";

export interface VoiceInfo {
  id: string;
  name: string;
  voice_type: string;
  category?: string;
  status?: string;
}
export type GenStatus = "pending" | "running" | "done" | "failed" | "nsfw";
export type WorkspaceScope = "team" | "personal" | "unknown";

export interface WorkspaceContext {
  scope: WorkspaceScope;
  id: string | null;
  name: string | null;
}

export interface ComfyRunRecord {
  v: number;
  run_id: string;
  target: "local" | "cloud";
  prompt_id: string | null;
  key_source: "personal" | "team";
  timing: { start: number | null; end: number | null; source: string | null; checked_at: number | null; reason?: string | null };
  cache: { state: "unknown" | "confirmed"; nodes: string[] | null };
  edited_keys: string[];
  credit: { state: "unknown" | "partial" | "zero"; reason: string; amount: number | null;
    by_model?: { model: string; credits: number; node_id?: string }[];
    complete: false; checked_at: number | null; revision: number };
}

export interface Asset extends AssetReferenceIdentity {
  id: string;
  generation_id: string;
  type: MediaType;
  file_path: string;
  thumbnail_path: string | null;
  source_url: string | null;
  cached: boolean;
}

export interface Reference extends AssetReferenceIdentity {
  id: string;
  type: "image" | "video" | "audio";
  file_path: string;
  thumbnail_path: string | null;
  source: string | null;
  role: string | null;
  source_url: string | null;
  cached: boolean;
}

export interface Generation {
  generator?: "kt" | "comfy" | null;
  id: string;
  worker_id: string;
  worker_name: string | null;
  prompt: string;
  display_prompt: string | null; // UI 표시용(칩 자리에 @소스명). 없으면 prompt
  model: string | null;
  params: Record<string, unknown> | null;
  color: string | null;
  status: GenStatus;
  created_at: string;
  sort_ts?: number | null; // 정렬 정밀 epoch — 무한 스크롤 키셋 커서(다음 페이지 요청에 사용)
  job_id?: string | null; // 힉스필드 잡 앵커 — 팀 카드(서버 UUID)↔로컬 개인메타 매핑용
  assets: Asset[];
  references: Reference[];
  tags: string[];
  auto_tags: string[]; // 자동 태그(별도 네임스페이스 — 사이드바 필터 전용, 카드 미표시)
  shared: boolean;
  shared_at?: string | null; // 마지막 공유 시각(UTC "YYYY-MM-DD HH:MM:SS") — 팀 탭 '새로 들어옴' 판정
  parent_gen_id: string | null; // 파생(derived) 부모 — 재생성·가져오기본
  child_count?: number; // 이 결과물을 부모로 한 파생/사용 수(히스토리 ⑂N 뱃지)
  source_count?: number; // 이 결과물이 @소스로 쓴 재료(reference 부모) 수
  is_source: boolean; // 소스 라이브러리 등록 여부(@ 참조)
  source_name: string | null; // @이름
  comment: string | null; // 카드 코멘트(메모, 레거시 — UI 미사용)
  error: string | null; // 실패 사유(status=failed 일 때)
  execution_phase?: "preparing" | "pending" | "claimed" | "submitting" | "tracking" | "verifying" | "blocked" | "recovery_required" | "done" | "failed" | "canceled" | "running" | null;
  provider_status?: string | null;
  recovery_probe_status?: "no_match" | "unique" | "multiple" | "unreachable" | null; // 모호 제출 자동조사 결론 — 복구 안내 문구용(unreachable = 지금 최신 100건 범위로 자동 확인 불가)

  last_checked_at?: string | null;
  next_check_at?: string | null;
  check_failures?: number;
  comment_count: number; // 공유 코멘트 스레드 글 수
  has_unread: boolean; // 미확인 코멘트 존재(C 뱃지)
  local_only: boolean; // 힉스필드에 없고 로컬에만 있음(흐림 처리 + '로컬 보기' 필터)
  invalid_input_result?: boolean; // 로컬 전용: 입력 검증 실패지만 이미 생성된 결과
  creator_uid: string | null; // 생성자 식별자(팀 워크스페이스)
  creator_name: string | null; // 사용자 지정 이름
  is_mine: boolean; // 내 생성물인가(아니면 팀원)
  workspace_scope: WorkspaceScope; // 현재 귀속 team|personal|unknown(레거시/미검증). 수동 보정 가능.
  workspace_id: string | null;
  workspace_name: string | null;
  project_id: string | null; // 귀속 프로젝트(작업 묶음·내부 식별자). null=미분류
  project_name?: string | null; // 프로젝트 표시 이름 — UI 는 이것만 보여준다(uuid 노출 금지)
  folder_path?: string | null; // 렌더 루트 기준 상대 폴더 경로(예 'ep001/c0010'). null=미지정
  deleted: boolean; // 휴지통(soft delete) — 카탈로그에서만 숨김. 힉스필드 원본 영향 없음
  is_final?: boolean; // v02 CMS: PM·Supervisor 가 지정한 최종(골드)
  is_held?: boolean; // 공유 검토 보류 — shared && !is_final 에서만 유효
  final_by?: string | null; // 최종 지정자 creator_uid
  mirror_pending?: boolean; // 서버 성공·로컬 미러 대기 — 실패가 아니며 재조회 후 자동 수렴
  share_revision?: number;
  remote_share_revision?: number | null;
  // 클라이언트 전용: 팀 조회/확정 응답의 번호만 전송하며 계정·서버 전환 뒤에는 폐기한다.
  _shareSnapshot?: { revision?: number; isCurrent: () => boolean };
  depth?: number; // 히스토리 형제 전용: 자기 'derived' 체인 깊이(루트=0) — 깊이별 그룹화·연결 방향용
  _ktPending?: string; // 내 작업에만 보이는 KT 요청 단계
  _comfyPending?: boolean; // 클라이언트 전용: comfy 실행 중 '내 작업'에 잠깐 띄우는 임시 카드(Comfy 로고). 서버 미저장.
  media_preservation_reason?: "shared" | "final" | "manual" | "admin" | null;
  media_preservation_status?: "none" | "pending" | "running" | "complete" | "partial" | "failed" | "capacity";
  media_preservation_attempts?: number;
  media_preservation_cached?: number;
  media_preservation_failed?: number;
  media_preservation_error?: string | null;
  media_preservation_next_retry_at?: string | null;
  media_preservation_updated_at?: string | null;
}

export interface EditHistory {
  focus_id: string;
  versions: (Generation & { parent_hidden?: boolean; has_edit_state?: boolean })[];
  truncated: boolean;
  local_source: boolean;
}

// 한 결과물의 가계(히스토리) — 레시피 씬('어떻게 만들었나' 노드) 구성 재료. relation 별 분리.
export interface History {
  ancestors: Generation[]; // 파생 부모 → … → 루트(버전 체인)
  materials: Generation[]; // 이 결과물이 @소스로 쓴 재료 ⬆
  target: Generation;
  children: Generation[]; // 파생 버전 ⬇(최신순)
  used_by: Generation[]; // 이 결과물을 @소스로 쓴 것(사용처)
  siblings: Generation[]; // 같은 입력 소스를 공유한 약한 형제
}

// 연결된 가계 전체 그래프 — 구성탭 히스토리 트리(원본→파생 한눈에).
export interface HistoryEdge {
  parent_gen_id: string;
  child_gen_id: string;
  relation: string; // 'derived' | 'reference'
}
export interface HistoryGraph {
  nodes: Generation[];
  edges: HistoryEdge[];
  root_ids: string[]; // 원본(부모 없는 노드)
  focus_id: string; // 진입(포커스)한 결과물
  truncated?: boolean; // 안전상한(limit)에 닿아 계보 일부가 생략됨(무음 절단 방지 표식)
}

// 프로젝트(작업 묶음) — 공유·이동의 단위. Assets 패널의 폴더(ProjectsInfo)와 별개.
export interface Project {
  former_names?: string[];
  local_sync_warning?: string | null;
  asset_root_path?: string | null;
  asset_root_revision?: string;
  id: string;
  name: string;
  kind: string; // 'team' | 'personal'
  created_by: string | null;
  created_at: string;
  archived: boolean;
  count: number; // 내 작업(viewer) 기준 결과물 수 — 사이드바 My Work 용
  total?: number; // 프로젝트 전체 결과물 수(작성자 무관) — 관리자 탭에서 표시
  workspace_scope: WorkspaceScope;
  workspace_id: string | null;
  workspace_name: string | null;
}

export interface ProjectsResponse {
  projects: Project[];
  unassigned: number; // 미분류 결과물 수
  archived_count?: number; // 보관된 프로젝트 수(보관함 지연 로딩 판단용)
}

/** 공유 폴더의 배타적 상태 개수. 일반 공유에는 최종/보류가 포함되지 않는다. */
export interface FolderReviewCounts {
  final: number;
  held: number;
  shared: number;
}

// 공유 & 리뷰 탭의 폴더 카드 — 고른 폴더 바로 아래 폴더 하나(그 아래 전부를 센다).
export interface FolderCard {
  path: string;
  name: string; // 고른 폴더 아래의 이름(C0040)
  count: number;
  subfolders?: number; // 바로 아래 폴더 수 — 카드 이름표의 "컷 N" 표시용(두 번 클릭은 있든 없든 그 폴더로 들어간다, 2026-10-13 ②). 옛 서버는 안 준다(= 0)
  rep: boolean; // 표지가 팀이 정한 대표인가(아니면 가장 최근 것)
  cover: FolderCover;
  // 에피소드 화면용 집계(2026-10-13) — 건수와 같은 범위에서 센다. 옛 공유 서버는 안 준다(화면이 그 표시만 뺀다).
  video_count?: number; // 그 폴더(하위 포함)의 영상 수
  rep_count?: number; // 바로 아래 폴더 중 대표를 정한 수
  last_shared_at?: string | null; // 그 폴더에서 가장 늦게 공유된 것의 시각(UTC) — 표지의 것이 아니다
  last_shared_by?: string | null; // 그것을 만든 사람의 표시 이름(모르면 null)
  children?: FolderCardChild[]; // 바로 아래 폴더 미리보기 — 이름순 앞 몇 개(나머지 수 = subfolders − 길이)
  // 그 폴더(하위 포함)의 최종·보류 수 — 사이드바 폴더 숫자와 같은 규칙. 일반 공유 수 = count - final_count - held_count.
  final_count?: number;
  held_count?: number;
  // 컷 화면의 리스트용(2026-10-13 오후). 옛 공유 서버는 안 준다.
  workers?: { name: string | null; count: number }[]; // 만든 사람별 건수(많은 순 몇 명) — 이름을 모르면 null
  takes?: FolderCardTake[]; // 하위 폴더가 없는 카드만 — 그 컷의 생성물 미리보기(대표가 맨 앞, 그 뒤 최신 순). 나머지 수 = count − 길이
}

// 폴더 카드의 표지 — 목록 행 전체가 아니라 **화면이 쓰는 칸만** 온다(서버 repo/folder_cover.py 의 `_COVER_FIELDS` 와 같은 목록 — 한쪽만
//  고치지 않는다). 목록 행 전체를 실으면 카드 한 장이 약 50KB 라 컷 300개 화면의 응답이 14.7MB 였다(15초마다 받는다 — 2026-10-13 실측).
//  그림(assets 첫 장) · 정보 줄(모델·만든 사람·생성일·최종/보류·params 의 길이) · 폴더 창을 열 때의 프로젝트. 목록에서 직접 묶은 카드
//  (lib/folderCardsLocal)는 목록 행을 그대로 넣는다 — 더 많은 칸이 들어 있어도 읽지 않는다.
export type FolderCover = Pick<
  Generation,
  "id" | "project_id" | "project_name" | "folder_path" | "model" | "params" | "creator_name" | "is_mine" | "created_at" | "is_final" | "is_held" | "assets"
>;

// 컷 줄의 생성물 띠 한 칸. 표지는 그림에 필요한 것만 온다.
export interface FolderCardTake {
  cover: Pick<Generation, "id" | "assets">;
  final: boolean;
  held: boolean;
  by: string | null; // 만든 사람의 표시 이름(모르면 null)
}

// 에피소드 카드의 컷 띠 한 칸. 표지는 그림에 필요한 것만 온다.
export interface FolderCardChild {
  path: string;
  name: string;
  count: number;
  rep: boolean;
  cover: Pick<Generation, "id" | "assets">;
}

export interface FolderCards {
  parent: string;
  own_count: number; // 고른 폴더에 직접 든 것 — 어느 카드에도 들지 않는다
  folders: FolderCard[];
}

export interface ProjectFolderNode {
  name: string;
  path: string; // Render 폴더 기준 상대 경로. 루트 Render 는 빈 문자열.
  count: number; // 하위 전체 파일 수
  incomplete?: boolean; // 읽지 못한 항목이 있으면 count는 확인한 만큼만
  children: ProjectFolderNode[];
}

export interface ProjectFolderLink {
  project_id: string;
  root_path: string;
  selected_path: string;
  updated_at?: string | null;
}

export interface ProjectFolderState extends ProjectFolderLink {
  render_path: string;
  tree: ProjectFolderNode | null;
  incomplete?: boolean;
  error: string | null;
  truncated: boolean;
}

// 멤버(=생성자) + 전역 역할(복수). 관리자 창. v02 RBAC PART 1.
export interface Member {
  uid: string;
  name: string | null;
  global_roles: string[]; // v02 전역 역할(복수): admin/product_manager/production_director/member
  is_mine: boolean;
  count: number; // 생성물 수
  email: string | null; // '나'(제공자)만
  status?: string | null; // 관리/PM에게만 제공. 일반 사용자는 null 또는 생략.
}

// 로그인 계정(보안) — 로드맵 §4-1/§4-2
export interface Account {
  email: string;
  name: string | null;
  status: string; // pending | approved | rejected
  global_roles?: string[]; // v02 전역 역할(복수)
  creator_uid: string | null;
  is_house?: boolean; // 서버 힉스필드(my_creator_uid)에 연결된 계정 = 워크스페이스 전환 등 서버 CLI 주체
  hidden?: boolean; // 관리자가 숨긴 계정(목록에서 가림, '숨김 계정만 보기'로 따로 본다)
  created_at: string;
  approved_at: string | null;
}

// 프로젝트 멤버 + 그 안에서의 역할(복수, v02 RBAC PART 1)
export interface ProjectMember {
  uid: string;
  name: string | null;
  roles: string[]; // project_manager/supervisor/creator (복수)
}

export interface AuthConfig {
  auth_enabled: boolean;
  has_accounts: boolean;
  manage_enabled?: boolean; // PM 대시보드(분리형) 활성 여부 — 버튼 노출 게이트
  features?: string[]; // 허브 기능 표식(lib/hubFeatures) — 옛 허브는 없다
  shared_team_server?: boolean; // 공유 팀 서버 본체인가 — auth_enabled 와 함께 허브·서버 직결·격리 로컬을 나눈다(옛 허브는 없다)
}

// 팀 크레딧 집계 — 각 계정 에이전트가 보고한 마지막 잔액(실시간 아님).
export interface CreditSummary extends BalancePartialTotals {
  total: number;
  accounts: { email: string; name: string; credits: number | null; plan?: string | null }[];
  total_complete?: boolean;
  total_fresh?: boolean;
  balance_meta?: BalancePartialTotals;
}

// 서버 콘솔 패널 — cmd 창에 보이던 정보(/api/console/summary, 로컬 전용).
export interface ConsoleLogTail {
  exists: boolean;
  updated_at: number | null; // epoch 초
  lines: string[];
}
export interface ConsoleSummary {
  app_version: string; // 릴리스 설치본만 값 있음
  install_mode: "release" | "server" | "development";
  port: number;
  local_worker?: boolean;
  cli: { available: boolean; pinned: string; path: string; version?: string | null };
  agent_log: ConsoleLogTail;
  hub_log: ConsoleLogTail;
}

// 로그인 계정 본인이 에이전트로 보고한 힉스필드 상태(비-하우스 계정 메뉴 — 읽기전용·마지막 동기화 기준).
export interface ReportedHfStatus {
  reported: boolean; // 보고 이력 있음? (false=에이전트 미연결)
  credits: number | null;
  plan?: string | null;
  cli_version?: string | null; // 해당 계정 에이전트가 실제 사용 중이라고 보고한 CLI 버전
  ffmpeg_h264?: boolean | null; // 마지막 보고에 Kling 영상 H.264 변환용 ffmpeg 가 있었나(null = 보고 없음·옛 서버) — 안내 전용
  connected?: boolean;
  workspaces: Workspace[];
}

// v02 전역 역할(사람 단위, 복수 보유 가능) — RBAC_CMS_DAM 로드맵 §1-1.
export const GLOBAL_ROLES = [
  "admin",
  "product_manager",
  "production_director",
  "member",
] as const;
export const GLOBAL_ROLE_LABEL: Record<string, string> = {
  admin: "Admin · 시스템·가입·전역인사",
  product_manager: "Manager · 프로젝트 생성·역할부여",
  production_director: "Director · 제작총괄·전체읽기",
  member: "Member · 기본 작업자",
};

// v02 프로젝트 역할(그 프로젝트 안) — 로드맵 §1-2.
export const PROJECT_ROLES = ["project_manager", "supervisor", "creator"] as const;
export const PROJECT_ROLE_LABEL: Record<string, string> = {
  project_manager: "PM · 검수(최종선택)·편집 저장",
  supervisor: "Supervisor · 작업+검수(최종선택)·편집 저장",
  creator: "Creator · 작업",
};

// 프로젝트 배치 시 자동 기본 역할(백엔드 rbac.GLOBAL_TO_PROJECT_DEFAULT 미러). 복수면 합집합.
export const GLOBAL_TO_PROJECT_DEFAULT: Record<string, string[]> = {
  admin: ["project_manager", "supervisor", "creator"],
  product_manager: ["project_manager"],
  production_director: ["supervisor", "creator"],
  member: ["creator"],
};
export function defaultProjectRoles(globalRoles: string[] | undefined): string[] {
  const acc = new Set<string>();
  for (const r of globalRoles || [])
    (GLOBAL_TO_PROJECT_DEFAULT[r] || ["creator"]).forEach((x) => acc.add(x));
  return (PROJECT_ROLES as readonly string[]).filter((r) => acc.has(r));
}

// 전역 역량 매트릭스 — 백엔드 rbac.GLOBAL_CAPS 미러(관리자 창 탭 노출 판정에 사용).
export const GLOBAL_CAPS: Record<string, string[]> = {
  admin: ["system", "approve_signup", "grant_global", "read_all"],
  product_manager: ["grant_project_role", "create_project", "read_all"],
  production_director: ["create_work", "read_all"],
  member: ["create_work"],
};
// 보유 역할(복수) 중 하나라도 이 역량을 가지면 true.
export function hasGlobalCap(roles: string[] | undefined, cap: string): boolean {
  return (roles || []).some((r) => (GLOBAL_CAPS[r] || []).includes(cap));
}

export interface Creator {
  uid: string;
  name: string | null;
  count: number;
  is_mine: boolean;
}

// 생성본 코멘트 스레드 항목(에셋 코멘트와 동일 모양, 키만 gen_id)
export type GenComment = AssetComment;

export interface Worker {
  id: string;
  name: string;
  account_type: string;
}

export interface Facets {
  colors: string[];
  tags: string[];
  auto_tags: string[]; // 자동 태그(별도 네임스페이스 — 필터 사이드바 전용)
  workers: Worker[];
}

export interface ModelInfo {
  display_name: string;
  job_set_type: string;
  type: string;
}

// 모델별 CLI 조절 가능 파라미터(동적 옵션)
export interface ModelParam {
  name: string;
  type: string; // string | integer | array | object …
  default: unknown;
  required: boolean;
  enum?: string[];
}
export interface ModelParamsOut {
  display_name?: string;
  job_set_type: string;
  type: string;
  params: ModelParam[];
  saved_at?: number;
  stale?: boolean;
}

export interface CostEstimate {
  credits: number;
  saved_at?: number;
  stale?: boolean;
}

export interface Workspace {
  id: string;
  name: string | null;
  plan_type: string; // free | team …
  credits: number | null;
  balance_meta?: BalanceMeta;
  is_selected: boolean; // 현재 컨텍스트
  user_role: string; // owner | member …
}

export interface WorkspaceOption {
  id: string;
  name: string;
  plan_type: string | null;
  credits: number | null;
  member_count: number;
  last_seen_at: string | null;
  console_tier?: "main" | "sub" | null; // 서브스페이스의 메인·서브(내린 서브·미연결 = null, 구서버 = 없음)
  console_order?: number | null; // 서브스페이스 왼쪽 목록과 같은 순서(메인 0 · 서브는 상태 묶음 → 끌어 정한 순서) — 미연결 = null
}

export interface WorkspaceMemberCandidate {
  uid: string;
  name: string | null;
  email: string | null;
  global_roles: string[];
  workspace_role: string | null;
}

export interface Filters {
  tab: "my" | "team" | "compose";
  worker_id?: string;
  color?: string;
  tag?: string;
  share_dir?: "mine" | "received"; // 공유한 것 / 공유 받은 것(타 작업자 생성)
  local_only?: boolean; // 로컬 보기 — 힉스필드에 없고 로컬에만 있는 것
  creator_uid?: string; // 특정 생성자(팀원)만 보기
  // 선택한 팀 워크스페이스들(중복 선택, OR). 빈 배열·없음 = 전체 보기.
  // 개인·미상 소속은 이 필터로 고를 수 없다 — workspace_id 를 못 가지기 때문이다
  // (docs/WORKSPACE_DATA_CONTRACT.md 정합성 규칙 2).
  workspace_ids?: string[];
  /** @deprecated 단일 선택 시절 저장값. 읽어서 workspace_ids 로 옮기는 데만 쓴다. */
  workspace_id?: string;
  project_id?: string; // 프로젝트 필터. 특정 id 또는 'none'(미분류)
  folder_path?: string; // 폴더 필터(접두사) — 그 폴더 + 하위 전부. 프로젝트 선택 시 해제
  search?: string;
  include_deleted?: boolean; // 휴지통(지운 생성물) 함께 보기 — 정상+지운것, 지운건 흐리게
  deleted_only?: boolean; // 지운 것만 보기(휴지통 전용 뷰)
}

// 서버사이드 인스턴트 필터까지 포함한 조회 쿼리(무한 스크롤이 서버에서 거름).
// App 이 흩어진 필터 상태(typeFilter/colorFilter/…)를 이 하나로 합쳐 보낸다.
export interface GenQuery extends Filters {
  // 개인 소속 전체(기존 조회 권한 내). unknown은 개인으로 추정하지 않는다.
  workspace_scope?: "personal";
  media_type?: "image" | "video" | "audio"; // 'all' 은 생략
  colors?: string[]; // 다중 컬러(OR)
  tags?: string[]; // 다중 태그(OR)
  auto_tags?: string[]; // 무장된 전역 태그(OR)
  shared_only?: boolean; // 팀 공유된 것만
  review_filter?: "shared" | "held" | "resolve"; // 최종 제외
  comment_only?: boolean; // 코멘트 있는 것만
  final_only?: boolean; // 최종(골드)만
}

// 전역 파생값(무한 스크롤 모드에서 클라이언트 전량 로드 대체)
export interface GenStats {
  failed_count: number;
  has_unread: boolean;
  unread_count?: number; // 신백엔드: 알림 대상 미확인 코멘트 수(구백엔드는 필드 없음)
}

export interface NotificationComment {
  id: string;
  text: string;
  author: string;
  author_name: string | null;
  created_at: string;
  gen_id: string;
  thumbnail_url: string | null;
  project_id: string | null;
  unread: boolean;
}

// Assets(구성) 패널 — PV 구성탭(폴더 트리)
export interface AssetNode {
  name: string;
  type: "dir" | "image" | "video" | "audio";
  path: string;
  mtime?: number | null; // 파일 수정시각(epoch 초) — 날짜별 구분용. 폴더는 없음
  version?: string | null; // 캐시버스터(수정시각 나노초+파일크기) — 썸네일 URL 에 붙여 원본 변경 시 새로 로드. 폴더는 없음
  children?: AssetNode[];
}

export interface AssetTree {
  complete?: boolean;
  project: string;
  name: string;
  children: AssetNode[];
}

export interface ProjectsInfo {
  aliases?: Record<string, string>;
  projects: string[];
  default: string;
  root: string;
  linked?: string[]; // PM 프로젝트에 연결된(자동 마운트) 이름 — 드롭다운 라임색 구분
}

// 등록된 외부 폴더(마운트) — 임의 경로 폴더에 이름을 붙여 프로젝트처럼 추가
export interface AssetMount {
  name: string;
  path: string;
  exists?: boolean;
  auto?: boolean; // PM 프로젝트 설정에서 자동으로 노출된 읽기 전용 마운트
  restore_state?: "pending" | "confirmed" | "failed";
}

// 분리 창 파일별 메타데이터(소스/태그/코멘트/컬러)
export interface AssetMeta {
  is_source: boolean;
  source_name: string | null;
  tags: string[];
  comment: string | null;
  color: string | null;
  comment_count: number;
  has_unread: boolean; // 미확인 코멘트 존재(C 뱃지)
}

// 파일 코멘트 스레드 항목
export interface AssetComment {
  id: string;
  author: string;
  author_name: string | null;
  author_role?: string | null; // 이름 앞 역할 알약(Director·Supervisor·Manager) — 옛 서버는 칸이 없다
  text: string;
  created_at: string;
  parent_id: string | null; // 답글이면 부모 id
  unread?: boolean; // 생성본 코멘트 전용 — 내가 아직 확인 안 한 새 코멘트(NEW 표시·클릭해 확인)
  private?: boolean; // 비공개 — 내 로컬 DB 에만 있고 팀에게 안 보임(글씨색 구분)
  mine?: boolean; // 내가 쓴 글 — 저장한 쪽의 판정(옛 서버는 칸이 없다)
  drawings?: CommentDrawingMeta[]; // 붙은 그림의 메타만(그림이 없으면 칸이 없다) — 생성물·어셋 코멘트 공통
}

// 코멘트 그림의 대상 — 생성물은 genId, 어셋(파일)은 project·path 로 짝짓는다(설계 어셋코멘트그림 §4).
//  그림 조회·크게 보기 겹쳐 보기가 이 대상을 들고 다녀, 어셋 그림을 생성물 API 로 묻거나 다른 대상의 크게 보기에 겹치지 않는다.
export type CommentTarget =
  | { kind: "generation"; genId: string }
  | { kind: "asset"; project: string; path: string };

// 코멘트에 붙은 그림(획 목록 v1)의 메타 — 획·영상 미리보기 본문은 그림마다 따로 받는다(설계 크게보기_코멘트그림 §10 C5).
export interface CommentDrawingMeta {
  id: string;
  idx: number; // 붙는 순서
  kind: "image" | "video";
  width: number; // 좌표계 = 원본 크기
  height: number;
  time_sec: number | null; // 영상만 — 책갈피 시각
  has_thumb: boolean; // 영상 미리보기(JPEG)가 있나 — 없어도 정상(획만 보인다)
  content_hash: string;
  v: 1;
}
// 그림 1장의 본문(GET …/drawings/{id}) — strokes 는 획 목록 v1({v:1, items}) 그대로
export interface CommentDrawingBody extends Omit<CommentDrawingMeta, "v"> {
  comment_id: string;
  strokes: { v: number; items: unknown[] };
}
// comments-v2 로 보내는 그림 1장 — content_hash 는 브라우저가 계산해 보낸다(서버가 다시 계산해 대조한다)
export interface CommentDrawingIn {
  id: string;
  idx: number;
  kind: "image" | "video";
  width: number;
  height: number;
  time_sec: number | null;
  strokes: { v: 1; items: unknown[] };
  thumb_b64: string | null;
  content_hash: string;
}
// 크게 보기에서 겹쳐 볼 코멘트 그림(코멘트 창의 그림을 눌렀을 때)
export interface CommentDrawingView {
  target: CommentTarget;
  commentId: string;
  drawing: CommentDrawingMeta;
  author: string | null;
}

// 중간클릭 정보 팝업 대상 (generation 카드 또는 Assets 파일)
export type InfoTarget =
  | { kind: "generation"; gen: Generation; x: number; y: number; sceneId?: string; cardId?: string }
  | { kind: "file"; project: string; node: AssetNode; meta?: AssetMeta; x: number; y: number };

// 카드 아래 변 가운데에 붙이는 표(폴더 창의 '방금 누른 카드' 자리) — 편집 탭이 타임라인에 넣은 카드를 알린다("V1 - 선택 카드").
// lead = 지금 뷰어에 보이는 것(라임). 나머지는 옅게.
export interface CardMark {
  label: string;
  lead: boolean;
  short?: string; // 작은 카드에 보이는 짧은 글("V1"·"V1·L") — 편집 탭 풀만 준다(CSS 가 data-short 로 바꿔 보인다)
}

// 클릭 시 떠오르는 미디어 미리보기(이미지 표시 / 영상 재생)
export interface PreviewItem {
  url: string;
  type: "image" | "video" | "audio";
  name: string;
  genId?: string; // 결과물 미리보기면 그 generation id('구성에서 보기'용). 에셋(파일)이면 없음.
  // 연 곳이 이미 화면에 띄운 썸네일 URL(같은 URL 이어야 브라우저 캐시에서 즉시 뜬다). 원본이 오는 동안 그림은 바탕,
  // 영상은 표지로 깐다. 없으면 종전대로 원본만.
  thumb?: string | null;
  // '마지막으로 본' 표시를 어느 묶음에 남길지. 캔버스에서 열었을 때만 둘 다 채운다 —
  // card_id 는 씬 간 유일하지 않아(importScene) scene_id 와 짝이어야 한다.
  sceneId?: string;
  cardId?: string;
  assetPath?: string; // 어셋(파일) 미리보기면 그 프로젝트 안 경로 — Ctrl 카드 단추가 그 칸을 찾는다
}
export interface PreviewTarget {
  url: string;
  type: "image" | "video" | "audio";
  name: string;
  genId?: string; // 결과물 미리보기면 그 generation id('구성에서 보기'용). 에셋(파일)이면 없음.
  thumb?: string | null; // PreviewItem 과 같은 뜻
  sceneId?: string; // PreviewItem 과 같은 뜻 — 캔버스에서 연 경우에만
  cardId?: string;
  assetPath?: string; // PreviewItem 과 같은 뜻
  // 같은 목록(그리드/폴더)의 이미지·영상 — 있으면 ←/→ 방향키로 이전·다음 이동(생성·에셋 공통).
  items?: PreviewItem[];
  viewOnlyCard?: boolean; // Comfy 등 생성 결과를 쌓지 않는 카드도 마지막으로 본 자리는 기록한다
  index?: number; // items 내 현재 위치
  drawing?: CommentDrawingView; // 열자마자 겹쳐 볼 코멘트 그림(떠 있는 코멘트 창에서 그림을 눌러 연 경우)
}

// WebSocket 진행률 메시지
export interface ProgressMessage {
  version?: number;
  ready?: boolean;
  running?: boolean;
  seq?: number;
  receiver_id?: string;
  action_id?: string;
  type:
    | "mvboard_running_changed"
    | "mcp_screen_action"
    | "scene_writer_want"
    | "scene_writer_changed"
    | "queued"
    | "progress"
    | "kt_result_save"
    | "asset_sync_changed"
    | "synced"
    | "team_watch_status"
    | "team_changed"
    | "team_comments_changed"
    | "assets_changed"
    | "manage_changed"
    | "credits_changed"
    | "flash"
    | "resolve_selection"
    | "resolve_usage"
    | "open_generation";
  comment_id?: string;
  open_id?: string;
  generation_id?: string;
  generation_ids?: string[];
  selected_count?: number;
  truncated?: boolean;
  selection_id?: string;
  status?: GenStatus;
  result_url?: string | null;
  key?: string;
  error?: string;
  message?: string; // flash: 계정 범위 사용자 안내
  projects?: string[]; // assets_changed: 변경된 어셋 프로젝트 이름들(관련 창만 갱신)
  origins?: Array<{ client_id: string; mutation_id: string }>; // 변경 알림에 병합된 요청 출처
}
