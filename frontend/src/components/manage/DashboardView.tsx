import { useScopedConfirm } from "../../lib/useScopedConfirm";
// 통합 대시보드 — 상단 프로젝트 전체 요약, 하단 실제 폴더 기준 에피소드·시퀀스 사용량 구조.
// 프로젝트 클릭 → 에피소드 합계와 하위 시퀀스의 생성·최종·크레딧·시간·기간을 표시한다.
import { Fragment, type KeyboardEvent, type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { isHttpStatus } from "../../lib/http";
import { manageApi } from "../../lib/manageApi";
import { projectApi } from "../../lib/projectApi";
import { budgetPeriodLabel } from "../../lib/projectPlanning";
import { consoleLimitView } from "../../lib/workspaceConsole";
import { confirmLeaveCredits } from "../../lib/unloadGuard";
import { loadManageWorkspaceScope } from "../../lib/manageWorkspaceScope";
import { paginateUsageItems, USAGE_PAGE_SIZES } from "../../lib/usagePagination";
import {
  reconcileMapState,
  reconcileValueState,
} from "../../lib/stateReconciliation";
import type { ManageCaps } from "../../lib/useManageCaps";
import { PROJECT_ROLE_LABEL, type ProjectMember } from "../../types";
import { WorkspaceConsole } from "./console/WorkspaceConsole";
import { PROJECT_STATUS_OPTIONS } from "./ProjectPlanningDialog";
import {
  buildProjectUsageHierarchy,
  filterProjectUsage,
  plusDuration,
  type ProjectEpisodeUsage,
  type ProjectSequenceUsage,
} from "./projectUsageHierarchy";
import { HoverDetail, HoverMetric, WorkspaceUsageDashboard } from "./WorkspaceUsageDashboard";
import { MemberTable } from "./MemberTable";
import type { ManageProject, ProjectCreatorUsage, ProjectFolderUsage, ProjectModelUsage } from "./types";
import { creditCoverageText, usageSourceLabel } from "./usageSource";

import { fmtElapsed } from "../../lib/format";
import { formatCredits, roundCredits } from "../../lib/formatCredits";
function fmtBudgetCr(n: number): string {
  return formatCredits(n || 0);
}
function statusLabel(s?: string | null): string {
  return PROJECT_STATUS_OPTIONS.find((option) => option.value === s)?.label ?? "—";
}

function DashboardPagination({
  label,
  page,
  pageSize,
  totalPages,
  onPageChange,
  onPageSizeChange,
}: {
  label: string;
  page: number;
  pageSize: number;
  totalPages: number;
  onPageChange: (page: number) => void;
  onPageSizeChange: (pageSize: number) => void;
}) {
  return (
    <footer className="usage-pagination dash-pagination">
      <label>
        <span>Show</span>
        <select
          aria-label={`${label} 표시 개수`}
          value={pageSize}
          onChange={(event) => onPageSizeChange(Number(event.target.value))}
        >
          {USAGE_PAGE_SIZES.map((size) => <option key={size} value={size}>{size}</option>)}
        </select>
      </label>
      <span className="usage-page-status">Page {page} of {totalPages}</span>
      <div className="usage-page-buttons">
        <button
          type="button"
          aria-label={`${label} 이전 페이지`}
          disabled={page <= 1}
          onClick={() => onPageChange(page - 1)}
        >‹</button>
        <button
          type="button"
          aria-label={`${label} 다음 페이지`}
          disabled={page >= totalPages}
          onClick={() => onPageChange(page + 1)}
        >›</button>
      </div>
    </footer>
  );
}

function generationPeriod(start?: string | null, end?: string | null): ReactNode {
  const first = start?.slice(0, 10);
  const last = end?.slice(0, 10);
  if (!first && !last) return "—";
  if (!first || !last || first === last) return first || last || "—";
  return <>{first} ~<br />{last}</>;
}

// ── 안 C(Jay 2026-12-16): 값마다 칸 하나. 프로젝트 줄과 에피소드·시퀀스 줄이 같은 칸 묶음을 순서만 달리 쓴다.
const NONE = <span className="dim">—</span>;

interface UsageNumbers {
  count: number;
  shared?: number; // 옛 서버엔 없다 → '—'
  final: number;
  credits: number;
  sharedCredits?: number;
  finalCredits?: number;
  elapsed: number;
  duration?: number | null;
  sharedDuration?: number | null;
  models: ProjectModelUsage[];
}

// 옛 서버라 값이 없어도 생성이 0 이면 공유·최종 값은 확정 0 — 프로젝트 줄(modelSum)과 같은 규칙(Codex 리뷰 1)
const known = (value: number | undefined, count: number) => value ?? (count ? undefined : 0);

function folderNumbers(row: ProjectFolderUsage): UsageNumbers {
  return {
    count: row.count,
    shared: known(row.shared_count, row.count),
    final: row.final_count,
    credits: row.credits,
    sharedCredits: known(row.shared_credits, row.count),
    finalCredits: known(row.final_credits, row.count),
    elapsed: row.elapsed_seconds,
    duration: row.duration_seconds,
    sharedDuration: row.shared_duration_seconds,
    models: row.models || [],
  };
}

// 프로젝트 줄의 공유·공유/최종 크레딧 = 모델 줄 합(같은 팩트·정보 창과 같은 원천). 옛 서버면 undefined → '—'.
// 생성이 있는데 모델 줄이 없으면(모델 집계 없는 옛 서버) 0 이 아니라 모름(Codex 설계 확인 3).
function modelSum(
  models: ProjectModelUsage[],
  key: "shared_count" | "shared_credits" | "final_credits" | "duration_seconds" | "shared_duration_seconds",
  count: number,
): number | undefined {
  if (key === "duration_seconds" || key === "shared_duration_seconds") {
    return models.reduce<number | null | undefined>((sum, model) => plusDuration(sum, model[key]), null) ?? undefined;
  }
  if (!models.length) return count ? undefined : 0;
  if (models.some((model) => model[key] === undefined)) return undefined;
  return models.reduce((total, model) => total + (model[key] || 0), 0);
}

const percentOf = (part: number, total: number) => (total ? (part / total) * 100 : 0);

// 칸 너비(%) — 머리글이 두 줄이라 th:nth-child 대신 colgroup 으로 준다(시안 v13 비율)
const SUMMARY_COLS = [8, 4.5, 4, 6.5, 11.5, 7, 6, 6, 5, 4, 6, 6, 7.5, 6.5, 7.5];
const SEQUENCE_COLS = [9.5, 10, 5, 5, 5, 6, 6, 7.5, 6.5, 5.5, 6, 6, 7.5, 10.5];

const CREDIT_HEADS = <><th className="dash-gl">총</th><th>공유</th><th>최종</th></>;
const COUNT_HEADS = <><th className="dash-gl">생성</th><th>공유</th><th>최종</th></>;
const YIELD_HEADS = <><th className="dash-gl">공유</th><th>최종</th></>;
const TIME_HEADS = <><th className="dash-gl">생성 길이</th><th>공유 길이</th><th>렌더</th></>;

function GroupHead({ label, span }: { label: string; span: number }) {
  return <th className="dash-group dash-gl" colSpan={span}>{label}</th>;
}

function CreditCells({ u, totalTitle = "모델별 크레딧 사용", totalExtra }: { u: UsageNumbers; totalTitle?: string; totalExtra?: ReactNode }) {
  return (
    <>
      <td className="tnum dash-gl">
        <HoverMetric value={u.credits} rows={u.models} metric="credits" title={totalTitle} />
        {totalExtra}
      </td>
      <td className="tnum">
        {u.sharedCredits === undefined ? NONE : <HoverMetric value={u.sharedCredits} rows={u.models} metric="shared_credits" title="모델별 공유 크레딧" />}
      </td>
      <td className="tnum">
        {u.finalCredits === undefined ? NONE : <HoverMetric value={u.finalCredits} rows={u.models} metric="final_credits" title="모델별 최종 크레딧" />}
      </td>
    </>
  );
}

function CountCells({ u }: { u: UsageNumbers }) {
  return (
    <>
      <td className="tnum dash-gl"><HoverMetric value={u.count} rows={u.models} metric="count" title="모델별 생성" /></td>
      <td className="tnum">
        {u.shared === undefined ? NONE : <HoverMetric value={u.shared} rows={u.models} metric="shared" title="모델별 공유" />}
      </td>
      <td className="tnum"><HoverMetric value={u.final} rows={u.models} metric="final" title="모델별 최종 선택" /></td>
    </>
  );
}

function YieldCells({ u }: { u: UsageNumbers }) {
  return (
    <>
      <td className="tnum dash-gl">
        {u.shared === undefined ? NONE : (
          <span className="usage-score share">
            <HoverMetric value={percentOf(u.shared, u.count)} rows={u.models} metric="share_yield" title="모델별 공유 YIELD" />
          </span>
        )}
      </td>
      <td className="tnum">
        <span className="usage-score">
          <HoverMetric value={percentOf(u.final, u.count)} rows={u.models} metric="yield" title="모델별 최종 YIELD" />
        </span>
      </td>
    </>
  );
}

function TimeCells({ u }: { u: UsageNumbers }) {
  return (
    <>
      <td className="tnum dash-gl">
        {u.duration == null ? NONE : <HoverMetric value={u.duration} rows={u.models} metric="duration" title="모델별 생성 길이" />}
      </td>
      <td className="tnum">
        {u.duration == null ? NONE : <HoverMetric value={u.sharedDuration ?? 0} rows={u.models} metric="shared_duration" title="모델별 공유 길이" />}
      </td>
      <td className="tnum">{fmtElapsed(u.elapsed)}</td>
    </>
  );
}

function UsageMetricCells({ row }: { row: ProjectFolderUsage }) {
  const u = folderNumbers(row);
  return (
    <>
      <CountCells u={u} />
      <YieldCells u={u} />
      <CreditCells u={u} />
      <TimeCells u={u} />
      <td className="tnum dash-generation-period dash-gl">{generationPeriod(row.created_start, row.created_end)}</td>
    </>
  );
}

const memberNumber = (value: number) => Math.round(value || 0).toLocaleString();

// 정보 창은 마우스를 따라가지 않아 안을 스크롤할 수 없다 — 줄이 넘치면 뒤쪽을 '외 N명' 한 줄로 묶어 합계 줄이 늘 보이게 한다.
const MEMBER_DETAIL_ROWS = 12;

function sumMembers(members: ProjectCreatorUsage[]) {
  return members.reduce(
    (sum, member) => ({
      count: sum.count + (member.count || 0),
      shared: sum.shared + (member.shared_count || 0),
      final: sum.final + (member.final_count || 0),
      credits: sum.credits + (member.credits || 0),
    }),
    { count: 0, shared: 0, final: 0, credits: 0 },
  );
}

function MemberDetail({ members }: { members: ProjectCreatorUsage[] }) {
  const sharedKnown = members.every((member) => member.shared_count !== undefined);
  const overflow = members.length > MEMBER_DETAIL_ROWS;
  const named = overflow ? members.slice(0, MEMBER_DETAIL_ROWS - 1) : members;
  const rows = named.map((member) => ({
    key: member.uid,
    name: member.name || "팀원",
    count: member.count || 0,
    shared: member.shared_count || 0,
    final: member.final_count || 0,
    credits: member.credits || 0,
  }));
  if (overflow) rows.push({ key: "__rest", name: `외 ${members.length - named.length}명`, ...sumMembers(members.slice(named.length)) });
  const total = sumMembers(members);
  const cells = (row: { count: number; shared: number; final: number; credits: number }) => (
    <>
      <td>{memberNumber(row.count)}</td>
      <td>{sharedKnown ? memberNumber(row.shared) : "—"}</td>
      <td>{memberNumber(row.final)}</td>
      <td>{formatCredits(roundCredits(row.credits))}</td>
    </>
  );
  return (
    <>
      <strong className="usage-tooltip-title">멤버별 생성 · {members.length}명</strong>
      <table className="dash-member-table">
        <thead><tr><th /><th>생성</th><th>공유</th><th>최종</th><th>크레딧</th></tr></thead>
        <tbody>
          {rows.map((row) => <tr key={row.key}><td>{row.name}</td>{cells(row)}</tr>)}
          <tr className="tot"><td>합계</td>{cells(total)}</tr>
        </tbody>
      </table>
    </>
  );
}

// 멤버 = 옅은 알약 둘 + 나머지 '+N'. 올리면 멤버별 정보 창(지금까지의 title 말풍선을 대신한다).
function CreatorCell({ row }: { row: ProjectFolderUsage }) {
  const members = row.members || [];
  if (!members.length) return <td className="dash-creator-cell dim">—</td>;
  const shown = members.slice(0, 2);
  return (
    <td className="dash-creator-cell">
      <HoverDetail className="dash-member-pills" detail={<MemberDetail members={members} />}>
        {shown.map((member) => <span key={member.uid} className="dash-member-pill">{member.name || "팀원"}</span>)}
        {members.length > shown.length ? <span className="dash-member-pill more">+{members.length - shown.length}</span> : null}
      </HoverDetail>
    </td>
  );
}

function EpisodeUsageRow({
  row,
  collapsed,
  onToggle,
}: {
  row: ProjectEpisodeUsage;
  collapsed: boolean;
  onToggle: () => void;
}) {
  return (
    <tr className="dash-episode-usage-row">
      <td className="l">
        <button
          type="button"
          className="dash-episode-toggle"
          aria-expanded={!collapsed}
          onClick={onToggle}
        >
          <span className="dash-tree-arrow" aria-hidden="true">{collapsed ? "▸" : "▾"}</span>
          <span className="dash-folder-symbol episode" aria-hidden="true" />
          <span title={row.episode_name}>{row.episode_name}</span>
        </button>
      </td>
      <td className="dash-creator-cell dim">—</td>
      <UsageMetricCells row={row} />
    </tr>
  );
}

// zebra = 폴더 아래 둘째·넷째… 줄(첫 줄은 어둡게, 다음부터 번갈아 회색 — Jay 2026-12-16)
function SequenceUsageRow({ row, zebra }: { row: ProjectSequenceUsage; zebra: boolean }) {
  return (
    <tr className={`dash-sequence-usage-row${zebra ? " dash-zebra" : ""}`}>
      <td className="l">
        <span className="dash-sequence-path" title={row.folder_path}>
          <span className="dash-tree-indent" aria-hidden="true" />
          <span className="dash-folder-symbol sequence" aria-hidden="true" />
          <span>{row.sequence_name}</span>
        </span>
      </td>
      <CreatorCell row={row} />
      <UsageMetricCells row={row} />
    </tr>
  );
}

// ── 선택 프로젝트: 실제 폴더·생성물 기준 에피소드 → 시퀀스 사용량
function ProjectDetail({
  summaryCard,
  pid,
  folders,
  projName,
  usageSource,
  usageScope,
}: {
  summaryCard: ReactNode;
  pid: string | null;
  folders: ProjectFolderUsage[];
  projName: string;
  usageSource?: string;
  usageScope?: string;
}) {
  const [sequencePage, setSequencePage] = useState(1);
  const [sequencePageSize, setSequencePageSize] = useState<number>(USAGE_PAGE_SIZES[0]);
  const [collapsedEpisodes, setCollapsedEpisodes] = useState<Set<string>>(() => new Set());
  const [query, setQuery] = useState("");
  // 검색 알약 — Enter 로 쌓고, 지금 치는 글과 함께 모두 맞아야 보인다(Jay B안 2026-11-05)
  const [terms, setTerms] = useState<string[]>([]);
  const allEpisodes = useMemo(() => buildProjectUsageHierarchy(folders), [folders]);
  const episodes = useMemo(() => filterProjectUsage(allEpisodes, [...terms, query]), [allEpisodes, terms, query]);
  const searching = terms.length > 0 || Boolean(query.trim());
  const sequenceCount = episodes.reduce((total, episode) => total + episode.sequences.length, 0);
  useEffect(() => {
    setSequencePage(1);
    setCollapsedEpisodes(new Set());
    setQuery("");
    setTerms([]);
  }, [pid]);
  const searchKey = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return; // 한글 조합 중 Enter 는 글자 확정만
    const text = query.trim();
    if (event.key === "Enter" && text) {
      event.preventDefault();
      setTerms((current) => (current.some((term) => term.toLowerCase() === text.toLowerCase()) ? current : [...current, text]));
      setQuery("");
      setSequencePage(1);
    } else if (event.key === "Backspace" && !query && terms.length) {
      setTerms((current) => current.slice(0, -1));
      setSequencePage(1);
    }
  };
  const removeTerm = (term: string) => {
    setTerms((current) => current.filter((item) => item !== term));
    setSequencePage(1);
  };
  // 한 번에 접기/펼치기 — 보이는 에피소드가 모두 접혀 있으면 펼치기, 아니면 전부 접기(Jay 2026-09-30)
  const allCollapsed = episodes.length > 0 && episodes.every((episode) => collapsedEpisodes.has(episode.episode_name));
  const toggleAll = () => setCollapsedEpisodes(allCollapsed ? new Set() : new Set(allEpisodes.map((episode) => episode.episode_name)));
  const pagedEpisodes = paginateUsageItems(episodes, sequencePage, sequencePageSize);

  const toggleEpisode = (episodeName: string) => {
    setCollapsedEpisodes((current) => {
      const next = new Set(current);
      if (next.has(episodeName)) next.delete(episodeName);
      else next.add(episodeName);
      return next;
    });
  };

  return (
    <section className="dash-project-section">
      <div className="dash-project-overview">{summaryCard}</div>

      {!pid ? (
        <div className="dash-detail-empty">
          위 표에서 <b>프로젝트를 클릭</b>하면 폴더별 생성 정보가 표시됩니다.
        </div>
      ) : (
        <div className="dash-tree-card dash-detail-card dash-sequence-card">
          <div className="hd">
            <div className="dash-detail-title">
              <h2>에피소드 · 시퀀스</h2>
              <span className="dash-scope-chip">프로젝트 · {projName}</span>
              {/* 프로젝트 상세와 같은 원천 — 팩트(팀 기록 장부)면 공유 안 한 컷도 포함됨을 명시. 구서버는 종전 문구. */}
              <span className="work-source-label">{usageSourceLabel(usageSource, usageScope)}</span>
            </div>
            <div className="dash-seq-tools">
              <span className="meta">{searching ? "찾음 · " : ""}에피소드 {episodes.length}개 · 시퀀스 {sequenceCount}개</span>
              {folders.length ? (
                <>
                  {terms.length ? (
                    <div className="dash-seq-pills">
                      {terms.map((term) => (
                        <button key={term} type="button" className="usage-drill-chip" title="이 검색어 빼기" aria-label={`검색어 ${term} 빼기`} onClick={() => removeTerm(term)}>
                          {term}<span aria-hidden="true">×</span>
                        </button>
                      ))}
                    </div>
                  ) : null}
                  <div className="work-search dash-seq-search">
                    <span className="work-search-ic">🔍</span>
                    <input value={query} aria-label="에피소드·시퀀스 검색" placeholder="에피소드·시퀀스·멤버 검색" title="Enter = 검색어 알약으로 · 알약이 모두 맞는 것만 보입니다"
                      onChange={(event) => { setQuery(event.target.value); setSequencePage(1); }} onKeyDown={searchKey} />
                  </div>
                  <button type="button" className="dash-seq-fold" disabled={!episodes.length || searching} onClick={toggleAll}
                    title={searching ? "검색 중에는 찾은 시퀀스를 모두 펼쳐 보입니다" : undefined}>
                    {allCollapsed ? "모두 펼치기" : "모두 접기"}
                  </button>
                </>
              ) : null}
            </div>
          </div>
          {folders.length ? (
            <div className="dash-tbl-scroll">
              <table className="dash-tree dash-sequence-table dash-grid">
                <colgroup>{SEQUENCE_COLS.map((width, index) => <col key={index} style={{ width: `${width}%` }} />)}</colgroup>
                <thead>
                  <tr>
                    <th className="c" rowSpan={2}>이름</th>
                    <th className="c dash-member-header" rowSpan={2}>멤버</th>
                    <GroupHead label="개수" span={3} />
                    <GroupHead label="YIELD" span={2} />
                    <GroupHead label="크레딧(사용)" span={3} />
                    <GroupHead label="시간" span={3} />
                    <th className="dash-gl" rowSpan={2}>생성기간</th>
                  </tr>
                  <tr>{COUNT_HEADS}{YIELD_HEADS}{CREDIT_HEADS}{TIME_HEADS}</tr>
                </thead>
                <tbody>
                  {pagedEpisodes.items.map((episode) => {
                    const collapsed = !searching && collapsedEpisodes.has(episode.episode_name); // 검색 중엔 찾은 것을 다 보인다
                    return (
                      <Fragment key={episode.episode_name}>
                        <EpisodeUsageRow
                          row={episode}
                          collapsed={collapsed}
                          onToggle={() => toggleEpisode(episode.episode_name)}
                        />
                        {!collapsed
                          ? episode.sequences.map((sequence, index) => (
                            <SequenceUsageRow key={sequence.folder_path} row={sequence} zebra={index % 2 === 1} />
                          ))
                          : null}
                      </Fragment>
                    );
                  })}
                  {!episodes.length ? <tr><td className="dash-part-empty" colSpan={SEQUENCE_COLS.length}>검색 결과가 없습니다.</td></tr> : null}
                </tbody>
              </table>
            </div>
          ) : (
            <div className="dash-part-empty">
              등록된 프로젝트 폴더나 폴더에 연결된 생성물이 없습니다.
            </div>
          )}
          {folders.length ? (
            <div className="dash-legend">
              <span className="dim">
                공유·최종 = 공유한 · 최종 고른 생성물 · YIELD = 생성 중 공유 % · 최종 % · 생성 길이 = 만든 결과물 길이 합,
                공유 길이 = 그중 공유한 것(그림은 —) · 렌더 = 요청을 보낸 뒤 결과가 올 때까지 걸린 시간 합
              </span>
            </div>
          ) : null}
          {folders.length ? (
            <DashboardPagination
              label="에피소드"
              page={pagedEpisodes.page}
              pageSize={pagedEpisodes.pageSize}
              totalPages={pagedEpisodes.totalPages}
              onPageChange={setSequencePage}
              onPageSizeChange={(size) => {
                setSequencePageSize(size);
                setSequencePage(1);
              }}
            />
          ) : null}
        </div>
      )}
    </section>
  );
}

/** 관리 표 단추 — 표에서 바로 입력·수정하므로 연필(Jay 2026-12-22) */
function PencilIcon() {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L8 18l-4 1 1-4Z" />
      <path d="M13 20h7" />
    </svg>
  );
}

export function DashboardView({
  reloadSignal = 0,
  caps,
  workspaceId,
  onWorkspaceIdChange,
}: {
  reloadSignal?: number;
  caps: ManageCaps;
  workspaceId?: string;
  onWorkspaceIdChange?: (workspaceId?: string) => void;
}) {
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState("");
  const [selectedPid, setSelectedPid] = useState<string | null>(null); // 하단 상세 대상
  const [summary, setSummary] = useState<
    { projects: ManageProject[]; usage_source?: string; usage_scope?: string } | null
  >(null);
  const [members, setMembers] = useState<Map<string, ProjectMember[]>>(new Map());
  // 대시보드 자리에 여는 판 — 워크스페이스(서브스페이스 console ↔ 관리 표 table) 또는 프로젝트 상세(detail). 하나만 열린다.
  const [panel, setPanel] = useState<"table" | "console" | "detail" | null>(null);
  const [summaryPage, setSummaryPage] = useState(1);
  const [summaryPageSize, setSummaryPageSize] = useState<number>(USAGE_PAGE_SIZES[0]);
  // 프로젝트 생성·관리는 관리자 창의 '프로젝트' 탭에서만(Jay 2026-10-02 — 대시보드 '+ 프로젝트' 단추 제거). 그 탭과 같은
  // 기준(관리자 + PM 역할 — 관리자는 슈퍼유저가 아니라 생성 권한도 있어야 서버가 받는다)으로 빈 목록 안내 문구만 고른다.
  const canManageProjects = caps.system && (caps.createProject || caps.grantRole);
  // 관리 표는 계정 상세(이메일·가입 상태)가 나가므로 서버가 관리자·Manager 에게만 연다 — 아이콘도 같은 조건으로.
  const canOpenTable = caps.authOff || caps.system || caps.grantRole;
  // 워크스페이스 단추 — 관리자(system)·매니저(create_project·grant_project_role)만(Jay 2026-09-30). read_all 인 디렉터는 뺀다.
  // 인증 off(로컬 단독)는 전부 켜져 있다.
  const canOpenConsole = caps.loaded && (caps.authOff || caps.system || caps.createProject || caps.grantRole);
  // 관리 표는 워크스페이스 안에서만(Jay 2026-09-30) — 머리의 워크스페이스 단추로 들어가 판 안의 관리 표 단추로 오간다.
  const workspaceShown = canOpenConsole && (panel === "console" || panel === "table");
  // 프로젝트 상세(프로젝트 표 + 에피소드·시퀀스)는 머리의 '상세' 단추를 눌렀을 때만(Jay 2026-09-30)
  const detailShown = panel === "detail";
  const tableShown = workspaceShown && panel === "table" && canOpenTable;
  // 관리 표 단추 — 판 머리(서브 그룹 탭 앞·메인 머리 오른쪽·관리 표 검색칸 앞)에 그린다(Jay 2026-12-16). 머리가 없는 화면은 따로 한 줄.
  const ask = useScopedConfirm(panel, workspaceId, canOpenConsole, canOpenTable);
  const tableButton = canOpenTable ? (
    <button
      type="button"
      className={"usage-icon-button" + (tableShown ? " on" : "")}
      onClick={async () => { if (await confirmLeaveCredits(ask)) setPanel(tableShown ? "console" : "table"); }}
      title={tableShown ? "서브스페이스로 돌아가기" : "관리 표 — 멤버·그룹·프로젝트·크레딧을 표로 보고 고친다"}
      aria-label="관리 표"
      aria-pressed={tableShown}
    >
      <PencilIcon />
    </button>
  ) : null;
  // 매니저(read_all·인증 off)=팀 전체, 일반 멤버=내 사용량만(서버가 (uid, email) 로 강제 — Jay 2026-09-10).
  // 사용 현황 패널은 둘 다 보이고 범위·문구만 다르다. 전체 요약 API(summary) 는 매니저만.
  const readAll = caps.authOff || caps.readAll;
  const mine = !readAll;
  const usedTitle = mine ? "내 모델별 크레딧 사용" : "프로젝트 전체 모델별 크레딧 사용";

  const reloadPromiseRef = useRef<Promise<void> | null>(null);
  const pendingReloadRef = useRef(false);
  // 워크스페이스 전환 경합 가드 — in-flight 응답이 끝난 뒤 화면은 이미 다른 워크스페이스일 수
  // 있다. 요청 시점 스코프와 현재 스코프가 다르면 반영하지 않는다(WorkBoard 의 scopeKey 와 동일).
  const scopeRef = useRef(workspaceId);
  scopeRef.current = workspaceId;
  const detailShownRef = useRef(detailShown); // 끝난 요청이 대기 재조회를 이을 때 지금 상세 판이 열려 있는지 본다(L3-4)
  detailShownRef.current = detailShown;

  // 프로젝트 상세와 멤버를 함께 갱신한다. 작업 롤업 KPI 제거 후 작업 목록은 읽지 않는다.
  const reload = () => {
    if (reloadPromiseRef.current) {
      pendingReloadRef.current = true;
      return reloadPromiseRef.current;
    }
    const scopeAtStart = workspaceId;
    const inScope = () => scopeRef.current === scopeAtStart;
    // 성공한 응답만 반영하고 실패는 이전 데이터를 유지한다 — 일시 장애 폴링 1회가
    // 잘 보이던 대시보드를 "프로젝트 없음"으로 초기화하지 않게(null 덮어쓰기 금지).
    // read_all 판정이 서버와 어긋나도(스테일 캐시 등) 대시보드가 통째로 죽지 않게 —
    // 403 이면 일반 멤버용 API(자기 프로젝트만)로 폴백한다.
    const summaryP = (readAll
      ? manageApi.summary(workspaceId).catch((e) =>
          isHttpStatus(e, 403) ? manageApi.projectSummary(workspaceId) : Promise.reject(e),
        )
      : manageApi.projectSummary(workspaceId)
    )
      .then((d) => {
        if (inScope()) setSummary((previous) => reconcileValueState(previous, d));
        return null as string | null;
      })
      .catch((e) => String(e?.message || e) || "요약 조회 실패");
    const membersP = (readAll
      ? projectApi.allProjectMembers().catch((e) =>
          isHttpStatus(e, 403) ? projectApi.visibleProjectMembers() : Promise.reject(e),
        )
      : projectApi.visibleProjectMembers())
      .then((membersByPid) => {
        if (inScope()) {
          setMembers((previous) =>
            reconcileMapState(previous, new Map(Object.entries(membersByPid))),
          );
        }
        return null as string | null;
      })
      .catch((e) => String(e?.message || e) || "멤버 조회 실패");
    const request = Promise.all([summaryP, membersP])
      .then(([summaryError, membersError]) => {
        if (inScope()) setErr(summaryError || membersError || "");
      })
      .finally(() => {
        // 그 사이 상세 판을 닫았으면 예약된 재조회는 버린다 — 숨긴 요약을 읽었다(2026-10-03 Codex 코드 리뷰 A-4). 열 때 다시 읽는다.
        if (!detailShownRef.current) pendingReloadRef.current = false;
        // 대기 중인 재조회가 있으면 로딩을 넘겨주고 끄지 않는다 — 옛 요청이 스피너를 내리면
        // 이어지는 재조회 한 왕복 동안 "프로젝트 없음" 빈 상태가 스쳐 보인다(로딩 소유권 이전).
        if (!pendingReloadRef.current) setLoading(false);
        if (reloadPromiseRef.current === request) reloadPromiseRef.current = null;
        if (pendingReloadRef.current) {
          pendingReloadRef.current = false;
          // stale 클로저(옛 workspaceId)가 아니라 최신 렌더의 reload 를 호출해야
          // 전환 직후 대기 중이던 재조회가 새 워크스페이스로 나간다.
          void reloadRef.current();
        }
      });
    reloadPromiseRef.current = request;
    return request;
  };
  // 워크스페이스가 실제로 바뀔 때만 이전 공간 요약을 비운다 — 새 헤더 아래 이전 공간
  // 프로젝트·수치가 남던 오표시 방지. 첫 마운트·주기 재조회는 유지해 깜빡이지 않게.
  const summaryScopeRef = useRef(workspaceId);
  useEffect(() => {
    if (summaryScopeRef.current !== workspaceId) {
      summaryScopeRef.current = workspaceId;
      setSummary(null);
      setLoading(true);
    }
    setSelectedPid(null);
    setSummaryPage(1);
    if (detailShown) void reload();
  }, [workspaceId]);
  const reloadRef = useRef(reload);
  const seenReloadSignalRef = useRef(reloadSignal);
  reloadRef.current = reload;
  useEffect(() => {
    if (seenReloadSignalRef.current === reloadSignal) return;
    seenReloadSignalRef.current = reloadSignal;
    if (detailShown) reloadRef.current();
  }, [reloadSignal]);
  // 요약·멤버는 '상세' 판에서만 쓴다 — 닫혀 있는 동안은 30초 안전망·변경 신호에도 읽지 않고, 열 때 읽는다(2026-10-03 점검 L3-4)
  useEffect(() => { if (detailShown) void reloadRef.current(); }, [detailShown]);

  // 요약 행 = summary.projects(빈 프로젝트 포함) 기준 + 멤버(인원) 병합
  const rows = useMemo(() => {
    const list = summary?.projects || [];
    return list.map((p) => {
      const memberCount = p.pid ? members.get(p.pid)?.length || 0 : 0;
      return { p, memberCount };
    });
  }, [summary, members]);
  const pagedSummaryRows = paginateUsageItems(rows, summaryPage, summaryPageSize);

  // 상세를 열면 에피소드·시퀀스가 바로 보이게(Jay 2026-09-30) — 고른 프로젝트가 없거나 목록에서 빠졌으면 폴더(생성)가 있는 첫 프로젝트
  const shownPid = (selectedPid && summary?.projects.some((p) => p.pid === selectedPid) ? selectedPid : null)
    ?? summary?.projects.find((p) => p.pid && p.folders?.length)?.pid ?? summary?.projects.find((p) => p.pid)?.pid ?? null;
  const selProj = summary?.projects.find((p) => p.pid === shownPid);
  const selName = selProj?.name || "";

  // 요약의 로딩·오류는 '상세' 판 안에서만 — 바깥에서 조기 반환하면 워크스페이스를 고를 때마다 사용량·서브스페이스가 통째로
  // 내려갔다 다시 올라와 깜빡이고 '서브로 연결했지만…' 안내가 사라졌다(2026-10-03 점검 L3-1).
  // 표시할 데이터가 전혀 없을 때만 오류 화면 — 데이터가 있으면 유지하고 배너로 알린다.
  const detailState = loading && !summary ? <div className="manage-empty">불러오는 중</div>
    : err && !summary ? <div className="manage-empty">불러오기 실패: {err}</div> : null;
  const staleBanner = detailShown && err && summary ? (
    <div className="dash-stale-banner">갱신 실패: {err} — 마지막으로 성공한 데이터를 표시 중입니다</div>
  ) : null;

  const summaryCard = (
    <div className="dash-tree-card dash-detail-card dash-summary-card">
      <div className="hd">
        <div className="dash-detail-title">
          <h2>프로젝트 상세</h2>
          {/* 2026-09-09부터 사용량은 위 워크스페이스 사용 현황과 같은 팩트(팀 기록 장부). 구서버면 종전 라이브러리 집계. */}
          <span className="work-source-label">{usageSourceLabel(summary?.usage_source, summary?.usage_scope)}</span>
        </div>
        <span className="meta">전체 {rows.length}개</span>
      </div>
      <div className="dash-tbl-scroll">
        <table className="dash-tree dash-summary dash-grid">
          <colgroup>{SUMMARY_COLS.map((width, index) => <col key={index} style={{ width: `${width}%` }} />)}</colgroup>
          <thead>
            <tr>
              <th className="c" rowSpan={2}>프로젝트</th>
              <th rowSpan={2}>상태</th>
              <th rowSpan={2}>멤버</th>
              <th rowSpan={2}>크레딧(한도)</th>
              <GroupHead label="크레딧(사용)" span={3} />
              <GroupHead label="개수" span={3} />
              <GroupHead label="YIELD" span={2} />
              <GroupHead label="시간" span={3} />
            </tr>
            <tr>{CREDIT_HEADS}{COUNT_HEADS}{YIELD_HEADS}{TIME_HEADS}</tr>
          </thead>
          <tbody>
            {pagedSummaryRows.items.map(({ p, memberCount }) => {
              const b = p.planning?.budget_credits ?? null;
              // 서브스페이스 서브 프로젝트 = 서브스페이스의 이번 주기 계획(정기 + 추가), 아니면 종전 프로젝트 예산(설계 §13)
              const consoleLimit = p.console_limit ? consoleLimitView(p.console_limit) : null;
              const used = p.credits || 0;
              const projectMembers = p.pid ? members.get(p.pid) || [] : [];
              const memberTitle = projectMembers.length
                ? projectMembers
                  .map((member) => {
                    const roles = member.roles
                      .map((role) => PROJECT_ROLE_LABEL[role] || role)
                      .join(", ");
                    return `${member.name || member.uid}${roles ? ` · ${roles}` : ""}`;
                  })
                  .join("\n")
                : "멤버 없음";
              const planningDetails = [
                p.planning?.start_date ? `시작일 ${p.planning.start_date}` : null,
                p.planning?.due_date ? `종료일 ${p.planning.due_date}` : null,
                p.planning?.note ? `메모 ${p.planning.note}` : null,
              ].filter(Boolean).join("\n") || "기간 정보 없음";
              const models = p.models || [];
              const coverage = creditCoverageText(p); // 실제/견적/미상 — 구서버는 null
              const unknownCount = p.credit_unknown_count || 0;
              const generated = p.gen_count || 0;
              const usage: UsageNumbers = {
                count: generated,
                shared: modelSum(models, "shared_count", generated),
                final: p.final_count || 0,
                credits: used,
                sharedCredits: modelSum(models, "shared_credits", generated),
                finalCredits: modelSum(models, "final_credits", generated),
                elapsed: p.elapsed_total || 0,
                duration: modelSum(models, "duration_seconds", generated),
                sharedDuration: modelSum(models, "shared_duration_seconds", generated),
                models,
              };
              return (
                <tr
                  key={p.pid ?? "none"}
                  className={`dash-row${shownPid === p.pid ? " sel" : ""}${p.pid ? " clickable" : ""}`}
                  onClick={() => p.pid && setSelectedPid(p.pid)}
                >
                  <td className="c" title="클릭하면 아래에서 프로젝트 상세를 확인합니다.">
                    <span className="dash-name">{p.name}</span>
                  </td>
                  <td>
                    <span className="dash-hover-text" title={planningDetails}>
                      {statusLabel(p.planning?.status)}
                    </span>
                  </td>
                  <td>
                    <span className="dash-hover-text tnum" title={memberTitle}>{memberCount || "—"}</span>
                  </td>
                  <td className="tnum">
                    {consoleLimit ? (
                      <span className={consoleLimit.total != null ? "dash-hover-text" : "dim"} title={consoleLimit.title}>
                        {consoleLimit.total != null ? fmtBudgetCr(consoleLimit.total) : "없음"}
                        {(p.console_limit?.shared_projects ?? 0) > 1 ? <span className="dim"> · 함께 씀</span> : null}
                      </span>
                    ) : (
                    <span
                      className={b != null ? "dash-hover-text" : "dim"}
                      title={b != null
                        ? `${budgetPeriodLabel(p.planning)} 예산 한도 · ${fmtBudgetCr(b)} 크레딧${mine ? " · 팀 전체 한도 (내 사용과 기준이 다름)" : ""}`
                        : "예산 미설정"}
                    >
                      {b != null ? fmtBudgetCr(b) : "—"}
                    </span>
                    )}
                  </td>
                  <CreditCells
                    u={usage}
                    totalTitle={coverage ? `${usedTitle} · ${coverage}` : usedTitle}
                    totalExtra={unknownCount > 0 ? (
                      <span className="dim" title="크레딧을 모르는 생성물 수 — 0원이 아니라 작업자 PC 의 거래 대조가 안 된 건">
                        {" "}· 미상 {unknownCount}
                      </span>
                    ) : null}
                  />
                  <CountCells u={usage} />
                  <YieldCells u={usage} />
                  <TimeCells u={usage} />
                </tr>
              );
            })}
            {!rows.length && (
              <tr>
                <td colSpan={SUMMARY_COLS.length} className="dash-part-empty">
                  {readAll
                    ? `프로젝트가 없습니다. ${canManageProjects ? "관리자 창의 프로젝트 탭에서 만드세요." : "관리자에게 생성을 요청하세요."}`
                    : "참여 중인 프로젝트가 없습니다."}
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
      <div className="dash-legend">
        <span className="dim">
          {mine
            ? "행 클릭=아래 상세 · 한도=팀 전체 예산 · 사용=내 누적 크레딧 · 미상=크레딧을 모르는 건(0원 아님)"
            : "행 클릭=아래 상세 · 한도=설정 예산 · 사용=프로젝트 전체 누적 크레딧 · 미상=크레딧을 모르는 건(0원 아님)"}
        </span>
      </div>
      <DashboardPagination
        label="프로젝트 상세"
        page={pagedSummaryRows.page}
        pageSize={pagedSummaryRows.pageSize}
        totalPages={pagedSummaryRows.totalPages}
        onPageChange={setSummaryPage}
        onPageSizeChange={(size) => {
          setSummaryPageSize(size);
          setSummaryPage(1);
        }}
      />
    </div>
  );

  return (
    <div className="dash-view">
      {staleBanner}
      {/* 사용량을 가장 먼저 표시 — 매니저는 워크스페이스 전체(생성·크레딧·멤버·모델·폴더 효율), 일반 멤버는 내 기록만. */}
      <WorkspaceUsageDashboard
        reloadSignal={reloadSignal}
        workspaceId={workspaceId}
        onWorkspaceIdChange={onWorkspaceIdChange && (async (id) => { if (id === workspaceId || await confirmLeaveCredits(ask)) onWorkspaceIdChange(id); })}
        scope={mine ? "mine" : "all"}
        contextKey={caps.contextKey}
        consoleOpen={workspaceShown}
        onToggleConsole={canOpenConsole ? async () => await confirmLeaveCredits(ask) && setPanel((open) => (open === "console" || open === "table" ? null : "console")) : undefined}
        detailOpen={detailShown}
        onToggleDetail={async () => await confirmLeaveCredits(ask) && setPanel((open) => (open === "detail" ? null : "detail"))}
        tableSlot={workspaceShown ? (
          <div className="ws-panel">
            {tableShown
              ? <MemberTable key={`${workspaceId || ""}|${caps.exportSessionKey ?? ""}`} workspaceId={workspaceId} reloadSignal={reloadSignal} headAction={tableButton} />
              : <WorkspaceConsole caps={caps} reloadSignal={reloadSignal} selectedId={workspaceId} onSelectedChange={(id) => onWorkspaceIdChange?.(id)}
                  workingId={loadManageWorkspaceScope().workspaceId} headAction={tableButton} />}
          </div>
        ) : detailShown ? detailState ?? (
          <ProjectDetail
            summaryCard={summaryCard}
            pid={shownPid}
            folders={selProj?.folders || []}
            projName={selName}
            usageSource={summary?.usage_source}
            usageScope={summary?.usage_scope}
          />
        ) : null}
      />
    </div>
  );
}
