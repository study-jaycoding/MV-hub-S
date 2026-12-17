import { useT } from "../../lib/i18n";
import { type ReactNode, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { WorkspacePicker } from "./WorkspacePicker";
import { createPortal } from "react-dom";
import { fmtElapsed } from "../../lib/format";
import { formatCredits, roundCredits } from "../../lib/formatCredits";
import { isHttpStatus, subscribeAuthToken } from "../../lib/http";
import { getAccountNamespace, getConnectionKey, subscribeAccountContext } from "../../lib/accountScope";
import { useEscapeClose } from "../../lib/useEscapeClose";
import {
  manageApi,
  type TeamBucket,
  type TeamModelRow,
  type TeamOverview,
  type TeamProjectRow,
  type TeamWorkerRow,
} from "../../lib/manageApi";
import { modelDisplayName as modelLabel, useModelDisplayName } from "../../lib/modelCatalog";
import {
  buildHfUsageCsv,
  buildProjectDetailCsv,
  groupOutputCredits,
  groupOutputModels,
  HF_USAGE_REPORT_FILENAME,
  inferOutputModels,
  PROJECT_DETAIL_REPORT_FILENAME,
  splitUsageFolderPath,
  type OutputCreditCategory,
  type OutputModelUsage,
} from "../../lib/usageReport";
import { paginateUsageItems, USAGE_PAGE_SIZES } from "../../lib/usagePagination";
import { groupModelRows } from "../../lib/usageModelIndex";
import { reconcileValueState } from "../../lib/stateReconciliation";
import { workspaceCommandLabels } from "../../lib/workspaceCommand";
import {
  fillUsageTrendBuckets,
  formatUsageTrendBucket,
  getUsagePeriodRange,
  showUsageTrendLabel,
  type UsagePeriodUnit,
} from "../../lib/usagePeriod";
import type { WorkspaceOption } from "../../types";
import { UsagePeriodPicker } from "./UsagePeriodPicker";
import { CreditPoolSection } from "./CreditPoolSection";
import { chartScaleMax } from "../../lib/creditPlan";

type Metric = "credits" | "count";
// 오류는 출처별로 둔다 — 사용량 성공이 목록·보고서 실패 안내를 지우지 않고, 각자 자기 성공 때만 지운다(2026-12-17)
type TooltipMetric = Metric | "both" | "final" | "yield" | "shared" | "share_yield" | "shared_credits" | "final_credits" | "duration" | "shared_duration";
type ModelTooltipRow = Pick<TeamModelRow, "model" | "count" | "credits"> & {
  final_count?: number;
  shared_count?: number;
  shared_credits?: number;
  final_credits?: number;
  duration_seconds?: number | null;
  shared_duration_seconds?: number | null;
  output_type?: string | null;
};

// 영상·소리는 '개', 그림은 '장'(대시보드 정보 창 — Jay 2026-12-16)
function unit(row: ModelTooltipRow): string {
  return row.output_type === "image" ? "장" : "개";
}

function percent(part: number | undefined, total: number): string {
  return total ? (((part || 0) / total) * 100).toFixed(1) : "0.0";
}

function n(value: number): string {
  return Math.round(value || 0).toLocaleString();
}

// 표기는 공용 계약을 따른다. 더하기·나누기를 거친 값이라 잡음을 먼저 정리하고 넘긴다(roundCredits).
function credits(value: number): string {
  return formatCredits(roundCredits(value || 0));
}

// 공유 칸 — 옛 서버(shared_count 없음)는 '—', 있으면 수(0 포함)
function sharedText(value: number | undefined): string {
  return value == null ? "—" : n(value);
}

// 멤버·프로젝트 표의 생성·공유·최종 칸 — '숫자 | 고정 폭 % 자리'라 숫자 끝·% 끝이 세로로 맞는다(Jay 12-18 시안 A-2)
function Metric({ children, pct }: { children: ReactNode; pct?: string | null }) {
  return <span className="usage-metric"><span>{children}</span><small>{pct ? `${pct}%` : ""}</small></span>;
}

// 생성 대비 비율 칸 — 0% 는 회색(.zero)으로 흐리게
function RatePill({ part, total, kind, rate }: { part: number | undefined; total: number; kind: "share" | "final"; rate?: number }) {
  if (part == null) return <span className="usage-score zero">—</span>;
  const value = rate ?? (total ? (part / total) * 100 : 0);
  return <span className={`usage-score${kind === "share" ? " share" : ""}${value ? "" : " zero"}`}>{value.toFixed(1)}%</span>;
}

const WEEKDAYS = ["일", "월", "화", "수", "목", "금", "토"];
// 하루 단위 막대(주·달 보기)의 요일·오늘·앞날 — 시각 단위 막대는 날짜가 아니라 비워 둔다
function dayInfo(bucket: string): { weekday: string; today: boolean; future: boolean } | null {
  if (bucket.includes("T") || bucket.length < 10) return null;
  const date = new Date(Number(bucket.slice(0, 4)), Number(bucket.slice(5, 7)) - 1, Number(bucket.slice(8, 10)));
  const now = new Date();
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  return { weekday: WEEKDAYS[date.getDay()], today: date.getTime() === today.getTime(), future: date > today };
}

function shortName(value: string | null | undefined, fallback: string): string {
  return (value || "").trim() || fallback;
}

// 마우스를 올린 칸 위(자리가 없으면 아래)에 띄우는 정보 창 틀 — 모델별·멤버별 정보 창이 같이 쓴다.
function TooltipPortal({
  id,
  triggerRect,
  layoutKey = 0,
  children,
}: {
  id: string;
  triggerRect: DOMRect;
  layoutKey?: number; // 열린 채 내용 줄 수가 바뀌면 위치를 다시 잰다
  children: ReactNode;
}) {
  const tooltipRef = useRef<HTMLDivElement>(null);
  const [position, setPosition] = useState({ left: 0, top: 0, ready: false });

  useLayoutEffect(() => {
    const tooltip = tooltipRef.current;
    if (!tooltip) return;
    const bounds = tooltip.getBoundingClientRect();
    const margin = 8;
    const left = Math.max(
      margin,
      Math.min(triggerRect.right - bounds.width, window.innerWidth - bounds.width - margin),
    );
    const above = triggerRect.top - bounds.height - margin;
    const top = above >= margin
      ? above
      : Math.min(triggerRect.bottom + margin, window.innerHeight - bounds.height - margin);
    setPosition({ left, top: Math.max(margin, top), ready: true });
  }, [layoutKey, triggerRect]);

  if (typeof document === "undefined") return null;
  return createPortal(
    <div
      ref={tooltipRef}
      id={id}
      className="usage-tooltip usage-tooltip-portal"
      role="tooltip"
      style={{ left: position.left, top: position.top, visibility: position.ready ? "visible" : "hidden" }}
    >
      {children}
    </div>,
    document.body,
  );
}

function modelTooltipValue(row: ModelTooltipRow, metric: TooltipMetric): string {
  switch (metric) {
    case "both": return `${n(row.count)}${unit(row)} · ${credits(row.credits)} 크레딧`;
    case "credits": return `${credits(row.credits)} 크레딧`;
    case "shared_credits": return `${credits(row.shared_credits || 0)} 크레딧`;
    case "final_credits": return `${credits(row.final_credits || 0)} 크레딧`;
    case "final": return `${n(row.final_count || 0)}${unit(row)}`;
    case "shared": return `${n(row.shared_count || 0)}${unit(row)}`;
    case "yield": return `${n(row.final_count || 0)} / ${n(row.count)} · ${percent(row.final_count, row.count)}%`;
    case "share_yield": return `${n(row.shared_count || 0)} / ${n(row.count)} · ${percent(row.shared_count, row.count)}%`;
    default: return `${n(row.count)}${unit(row)}`;
  }
}

function durationText(seconds: number) {
  return seconds === 0 ? "0s" : fmtElapsed(seconds);
}

function DurationTable({ rows, shared }: { rows: ModelTooltipRow[]; shared: boolean }) {
  return (
    <table className="usage-duration-table">
      <thead><tr><th>모델</th><th>{shared ? "공유 개수" : "개수"}</th><th>{shared ? "공유 길이" : "길이"}</th></tr></thead>
      <tbody>
        {rows.map((row) => {
          const duration = row.duration_seconds == null ? null : shared ? row.shared_duration_seconds ?? 0 : row.duration_seconds;
          return (
            <tr key={row.model}>
              <th scope="row">{modelLabel(row.model)}</th>
              <td>{modelTooltipValue(row, shared ? "shared" : "count")}</td>
              <td className={duration == null ? "dim" : undefined}>{duration == null ? "—" : durationText(duration)}</td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}

function ModelTooltip({
  id,
  rows,
  metric,
  triggerRect,
  title,
}: {
  id: string;
  rows: ModelTooltipRow[];
  metric: TooltipMetric;
  triggerRect: DOMRect;
  title?: string;
}) {
  return (
    <TooltipPortal id={id} triggerRect={triggerRect} layoutKey={rows.length}>
      {title && <strong className="usage-tooltip-title">{title}</strong>}
      {metric === "duration" || metric === "shared_duration" ? (
        <DurationTable rows={rows} shared={metric === "shared_duration"} />
      ) : rows.length ? rows.map((row) => (
        <span key={row.model}>
          <b>{modelLabel(row.model)}</b>
          <em>{modelTooltipValue(row, metric)}</em>
        </span>
      )) : <span>모델 세부정보 없음</span>}
    </TooltipPortal>
  );
}

/** 글자·알약 같은 아무 내용에 마우스를 올리면 detail 정보 창을 띄운다(대시보드 멤버 칸). */
export function HoverDetail({
  children,
  detail,
  className = "",
}: {
  children: ReactNode;
  detail: ReactNode;
  className?: string;
}) {
  const tooltipId = useId();
  const [triggerRect, setTriggerRect] = useState<DOMRect | null>(null);
  const showTooltip = (element: HTMLElement) => setTriggerRect(element.getBoundingClientRect());
  return (
    <span
      className={className}
      tabIndex={0}
      aria-describedby={triggerRect ? tooltipId : undefined}
      onMouseEnter={(event) => showTooltip(event.currentTarget)}
      onMouseLeave={() => setTriggerRect(null)}
      onFocus={(event) => showTooltip(event.currentTarget)}
      onBlur={() => setTriggerRect(null)}
    >
      {children}
      {triggerRect && <TooltipPortal id={tooltipId} triggerRect={triggerRect}>{detail}</TooltipPortal>}
    </span>
  );
}

export function HoverMetric({
  value,
  rows,
  metric,
  title,
  suffix = "",
}: {
  value: number;
  rows: ModelTooltipRow[];
  metric: TooltipMetric;
  title?: string;
  suffix?: string;
}) {
  const tooltipId = useId();
  const [triggerRect, setTriggerRect] = useState<DOMRect | null>(null);
  const showTooltip = (element: HTMLElement) => setTriggerRect(element.getBoundingClientRect());
  const formattedValue = metric === "credits" || metric === "both" || metric === "shared_credits" || metric === "final_credits"
    ? credits(value)
    : metric === "yield" || metric === "share_yield"
      ? `${value.toFixed(1)}%`
      : metric === "duration" || metric === "shared_duration" ? durationText(value) : n(value);
  const displayValue = `${formattedValue}${suffix}`;
  if (!rows.length) {
    return <span className="usage-hover-metric no-detail">{displayValue}</span>;
  }
  return (
    <span
      className="usage-hover-metric"
      tabIndex={0}
      aria-describedby={triggerRect ? tooltipId : undefined}
      onMouseEnter={(event) => showTooltip(event.currentTarget)}
      onMouseLeave={() => setTriggerRect(null)}
      onFocus={(event) => showTooltip(event.currentTarget)}
      onBlur={() => setTriggerRect(null)}
    >
      {displayValue}
      {triggerRect && (
        <ModelTooltip id={tooltipId} rows={rows} metric={metric} triggerRect={triggerRect} title={title} />
      )}
    </span>
  );
}

// 고리 아래 유형 표의 한 줄 — 점·이름·크레딧·비율. 올리면 고리의 다른 조각이 흐려지고 모델별 정보 창이 뜬다.
function OutputLegendButton({
  row,
  models,
  ringActive,
  share,
  onActive,
}: {
  row: OutputCreditCategory;
  models: OutputModelUsage[];
  ringActive: boolean;
  share: number;
  onActive: (key: OutputCreditCategory["key"] | null) => void;
}) {
  const tooltipId = useId();
  const [triggerRect, setTriggerRect] = useState<DOMRect | null>(null);
  const showTooltip = (element: HTMLElement) => { setTriggerRect(element.getBoundingClientRect()); onActive(row.key); };
  const hideTooltip = () => { setTriggerRect(null); onActive(null); };

  return (
    <button
      type="button"
      className={`${ringActive || triggerRect ? "on" : ""}${row.count === 0 ? " empty" : ""}`}
      aria-label={`${row.label} 모델별 상세 · 총 ${n(row.count)}개 · ${credits(row.credits)} 크레딧`}
      aria-describedby={triggerRect ? tooltipId : undefined}
      onMouseEnter={(event) => showTooltip(event.currentTarget)}
      onMouseLeave={hideTooltip}
      onFocus={(event) => showTooltip(event.currentTarget)}
      onBlur={hideTooltip}
    >
      <i style={{ background: row.color }} /><span>{row.label}</span><b>{credits(row.credits)}</b><em>{(share * 100).toFixed(1)}%</em>
      {triggerRect && (
        <ModelTooltip
          id={tooltipId}
          rows={models}
          metric="both"
          triggerRect={triggerRect}
          title={`${row.label} 모델`}
        />
      )}
    </button>
  );
}

function UsageCreditRing({
  rows,
  outputModels,
  fallbackModels,
  totalCredits,
}: {
  rows: TeamOverview["by_output_type"];
  outputModels: TeamOverview["output_models"];
  fallbackModels: TeamOverview["by_model"];
  totalCredits: number;
}) {
  const [activeKey, setActiveKey] = useState<OutputCreditCategory["key"] | null>(null);
  const categories = useMemo(() => groupOutputCredits(rows || []), [rows]);
  const modelsByCategory = useMemo(
    () => groupOutputModels(outputModels?.length ? outputModels : inferOutputModels(fallbackModels || [])),
    [fallbackModels, outputModels],
  );
  const creditTotal = categories.reduce((sum, row) => sum + row.credits, 0);
  const countTotal = categories.reduce((sum, row) => sum + row.count, 0);
  const basisTotal = creditTotal || countTotal || 1;
  const active = categories.find((row) => row.key === activeKey) || null;
  const activeShare = active
    ? ((creditTotal ? active.credits : active.count) / basisTotal) * 100
    : 0;
  const radius = 58;
  const circumference = 2 * Math.PI * radius;
  let cursor = 0;
  const segments = categories.map((row) => {
    const basis = creditTotal ? row.credits : row.count;
    const share = basis / basisTotal;
    const start = cursor;
    cursor += share;
    return { row, share, start };
  });

  return (
    <div className="usage-credit-ring">
      <div className="usage-ring-visual">
        <svg viewBox="0 0 160 160" aria-label="결과 유형별 크레딧 비율">
          <circle className="usage-ring-track" cx="80" cy="80" r={radius} />
          {segments.filter((segment) => segment.share > 0).map(({ row, share, start }) => {
            const length = Math.max(0, share * circumference - 3);
            return (
              <circle
                key={row.key}
                className={`usage-ring-segment${activeKey && activeKey !== row.key ? " dim" : ""}`}
                cx="80"
                cy="80"
                r={radius}
                stroke={row.color}
                strokeDasharray={`${length} ${circumference - length}`}
                strokeDashoffset={-start * circumference}
                transform="rotate(-90 80 80)"
                tabIndex={0}
                aria-label={`${row.label} ${credits(row.credits)} 크레딧 ${(share * 100).toFixed(1)} 퍼센트`}
                onMouseEnter={() => setActiveKey(row.key)}
                onMouseLeave={() => setActiveKey(null)}
                onFocus={() => setActiveKey(row.key)}
                onBlur={() => setActiveKey(null)}
              />
            );
          })}
        </svg>
        <div className="usage-ring-center">
          <strong>{credits(active ? active.credits : totalCredits)}</strong>
          <span className={active ? "active" : ""}>{active ? `${active.label} ${activeShare.toFixed(1)}%` : "사용 크레딧"}</span>
        </div>
      </div>
      <div className="usage-type-legend">
        {segments.map(({ row, share }) => (
          <OutputLegendButton
            key={row.key}
            row={row}
            models={modelsByCategory[row.key]}
            ringActive={activeKey === row.key}
            share={share}
            onActive={setActiveKey}
          />
        ))}
      </div>
    </div>
  );
}

function DownloadIcon() {
  return (
    <svg aria-hidden="true" viewBox="0 0 20 20">
      <path d="M10 3v8m0 0 3-3m-3 3L7 8M4 13v3h12v-3" />
    </svg>
  );
}

interface PaginationState {
  page: number;
  pageSize: number;
  scope: string;
}

function useUsagePagination<T>(items: T[], scope: string) {
  const [state, setState] = useState<PaginationState>({
    page: 1,
    pageSize: USAGE_PAGE_SIZES[0],
    scope,
  });
  const requestedPage = state.scope === scope ? state.page : 1;
  const result = paginateUsageItems(items, requestedPage, state.pageSize);

  return {
    ...result,
    setPage: (page: number) => setState((current) => ({ ...current, page, scope })),
    setPageSize: (pageSize: number) => setState({ page: 1, pageSize, scope }),
  };
}

export function UsagePagination({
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
    <footer className="usage-pagination">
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

function DrillLabel({
  project,
  worker,
  onClear,
}: {
  project: TeamProjectRow | null;
  worker: TeamWorkerRow | null;
  onClear: () => void;
}) {
  if (!project && !worker) return <span className="usage-chart-scope">워크스페이스 전체</span>;
  return (
    <button type="button" className="usage-drill-chip" onClick={onClear} title="전체로 돌아가기">
      {worker
        ? `인원 · ${shortName(worker.creator_name, "이름 없는 멤버")}`
        : `프로젝트 · ${shortName(project?.project_name, "미분류")}`}
      <span>×</span>
    </button>
  );
}

// 재조회 중에는 같은 조건의 마지막 성공값과 오류를 함께 둔다. 조건이 바뀐 첫 렌더부터 이전 값은 쓰지 않는다.
type UsageError = string | { reason: string };
function useUsageResult<T>(key: string) {
  const [result, setResult] = useState<{ key: string; data: T | null; error: UsageError } | null>(null);
  const matching = result?.key === key ? result : null;
  if (result && !matching) setResult(null);
  const success = (data: T) => setResult(prev => reconcileValueState(prev, { key, data, error: "" }));
  const fail = (error: UsageError, discard: boolean) => setResult(prev => ({
    key, data: !discard && prev?.key === key ? prev.data : null, error,
  }));
  return { data: matching?.data, error: matching?.error, success, fail };
}

export function WorkspaceUsageDashboard({
  reloadSignal = 0,
  workspaceId = "",
  onWorkspaceIdChange,
  scope = "all",
  contextKey,
  tableSlot,
  consoleOpen = false,
  onToggleConsole,
  detailOpen = false,
  onToggleDetail,
}: {
  reloadSignal?: number;
  workspaceId?: string;
  onWorkspaceIdChange?: (workspaceId?: string) => void;
  /** all=매니저(팀 전체) · mine=일반 멤버 — 서버가 본인 기록으로 강제하므로 여기서는 문구·카드만 바꾼다. */
  scope?: "all" | "mine";
  contextKey?: string;
  /** 워크스페이스 — onToggleConsole 이 있으면 머리에 워크스페이스 단추를 그리고, 열려 있으면 머리글 아래에 tableSlot 만 그린다.
   *  tableSlot = 워크스페이스 판(서브스페이스 ↔ 관리 표 — 관리 표는 워크스페이스 안에서만, Jay 2026-09-30). */
  tableSlot?: ReactNode;
  consoleOpen?: boolean;
  onToggleConsole?: () => void;
  /** 프로젝트 상세 — onToggleDetail 이 있으면 워크스페이스 오른쪽에 '상세' 단추, 열려 있으면 tableSlot(프로젝트 상세)만 그린다. */
  detailOpen?: boolean;
  onToggleDetail?: () => void;
}) {
  const t = useT();
  const mine = scope === "mine";
  const showTable = (consoleOpen || detailOpen) && Boolean(tableSlot);
  // 구서버(read_all 전용)에 새 프론트가 붙으면 멤버는 403 — 빈 결과와 구분해 안내만 한다(코덱스 P2).
  const describeUsageError = (reason: unknown) =>
    mine && isHttpStatus(reason, 403)
      ? "이 서버 버전은 개인 사용량 조회를 지원하지 않습니다. 서버 업데이트 뒤 표시됩니다."
      : { reason: String(reason) };
  const errorText = (error?: UsageError) => typeof error === "object"
    ? `${t("사용량을 불러오지 못했습니다.")} ${error.reason}` : error && t(error);
  const [generation, setGeneration] = useState(0);
  const exportId = useRef(0);
  useLayoutEffect(() => {
    const changed = () => { exportId.current++; setGeneration(n => n + 1); };
    const offAuth = subscribeAuthToken(changed);
    const offAccount = subscribeAccountContext(changed);
    return () => { offAccount(); offAuth(); };
  }, []);
  const accountKey = JSON.stringify([getAccountNamespace(), getConnectionKey(), generation, contextKey, scope]);
  const baseScopeKey = JSON.stringify([accountKey, workspaceId]);
  const workspaceResult = useUsageResult<WorkspaceOption[]>(accountKey);
  const workspaces = workspaceResult.data ?? [];
  useLayoutEffect(() => () => { exportId.current++; }, [baseScopeKey]);
  const [chartPeriodUnit, setChartPeriodUnit] = useState<UsagePeriodUnit>("week");
  // ★기간을 표·통계·CSV 에도 적용할지(2026-09-23). 기본은 꺼짐 = 종전처럼 표는 전 기간, 차트만 기간별.
  //  켜면 상단 통계·멤버·프로젝트·모델·Yield·내보내기가 **차트와 같은 범위**를 본다.
  const [periodAppliesToAll, setPeriodAppliesToAll] = useState(false);
  const [chartAnchorDate, setChartAnchorDate] = useState(() => new Date());
  const [chartMetric, setChartMetric] = useState<Metric>("credits");
  const [chartModel, setChartModel] = useState("");
  // 필터는 같은 권한·공간 안에서 유지한다. 이전 조회의 수치는 보관하지 않는다.
  const [filterModels, setFilterModels] = useState<string[] | null>(null);
  const [selectedWorker, setSelectedWorker] = useState<TeamWorkerRow | null>(null);
  const [selectedProject, setSelectedProject] = useState<TeamProjectRow | null>(null);
  const [loading, setLoading] = useState(true);
  // "" | "hf"(HF 호환 CSV) | "detail"(프로젝트 상세 보고서) — 한 번에 하나만 내려받는다.
  const [exporting, setExporting] = useState<"" | "hf" | "detail">("");
  const [exportError, setExportError] = useState("");
  // 머리 선택기·왼쪽 목록 모두 부모가 확정한 공간을 따른다. 기간과 판 내부 편집은 유지한다.
  const [selectionScope, setSelectionScope] = useState(baseScopeKey);
  if (selectionScope !== baseScopeKey) {
    setSelectionScope(baseScopeKey);
    setSelectedWorker(null); setSelectedProject(null); setChartModel("");
    setFilterModels(null);
    setExporting(""); setExportError("");
  }
  const modelDisplayName = useModelDisplayName();

  const chartRange = useMemo(
    () => getUsagePeriodRange(chartPeriodUnit, chartAnchorDate),
    [chartAnchorDate, chartPeriodUnit],
  );
  const selectedCreatorFilter = selectedWorker
    ? selectedWorker.creator_uid || "__none__"
    : undefined;
  // 표·상단 통계·내보내기가 함께 쓰는 필터. 드릴은 늘 걸리고, 기간·모델은 '전체 적용'일 때만 걸린다.
  // 의존성도 실제로 걸리는 값만 — 꺼져 있을 때 차트 기간·모델을 바꾸면 같은 필터로 상단 사용량을 다시 읽었다(2026-10-03 점검 L3-3).
  const appliedRange = periodAppliesToAll ? chartRange : null;
  const appliedModel = periodAppliesToAll ? chartModel : "";
  const panelFilters = useMemo(() => ({
    workspaceId: workspaceId || undefined,
    ...(appliedRange
      ? {
          dateFrom: appliedRange.dateFrom,
          dateTo: appliedRange.dateTo,
          timeFrom: appliedRange.timeFrom,
          timeTo: appliedRange.timeTo,
          model: appliedModel || undefined,
        }
      : {}),
  }), [appliedModel, appliedRange, workspaceId]);
  const selectedProjectFilter = selectedProject
    ? selectedProject.project_id || "__none__"
    : undefined;
  // 표시·페이지네이션 scope 에는 reloadSignal 을 넣지 않는다 — 30초 안전망 갱신마다
  // 페이지가 1로 튕기고 드릴 스냅샷이 무효화되던 문제. 조회(fetch) effect 만 reloadSignal 로 재실행.
  const overviewKey = JSON.stringify([baseScopeKey, panelFilters]);
  const base = useUsageResult<TeamOverview>(overviewKey);
  const overview = base.data;
  const drillTargetKey = selectedWorker
    ? `worker:${selectedCreatorFilter}`
    : selectedProject
      ? `project:${selectedProjectFilter}`
      : "";
  const drillDisplayKey = JSON.stringify([overviewKey, drillTargetKey]);
  const drill = useUsageResult<TeamOverview>(drillDisplayKey);
  const denied = (reason: unknown) => isHttpStatus(reason, 401, 403, 404);
  const mismatch = (data: TeamOverview) => data.usage_scope !== undefined && data.usage_scope !== scope;
  const scopeError = "사용량 조회 범위가 바뀌었습니다. 다시 확인해 주세요.";

  useEffect(() => {
    let active = true;
    manageApi.workspaces()
      .then((response) => {
        if (!active) return;
        workspaceResult.success(response.workspaces || []);
      })
      .catch(reason => { if (active) workspaceResult.fail(describeUsageError(reason), denied(reason)); });
    // loading 은 overview 조회만 소유한다 — 가벼운 workspaces 응답이 먼저 와서 로딩을 끄면
    // 아직 수치가 없는 빈 패널("팀 워크스페이스 없음")이 잠깐 떠 오안내가 된다.
    return () => { active = false; };
  }, [reloadSignal, accountKey]);

  useEffect(() => {
    let active = true;
    // 판(워크스페이스·관리 표·상세)에 가려진 동안은 overview·드릴·timeseries 를 읽지 않는다 — 30초 안전망·변경 신호마다 안 보이는
    // 수치를 읽었다. 판을 닫으면 그때 읽는다. 머리글이 쓰는 workspaces 는 계속 읽는다(2026-10-03 점검 L3-4).
    if (showTable) return;
    setLoading(true);
    // 오류는 성공 때만 지운다 — 재조회 시작마다 지우면 실패가 반복될 때 배너가 빠졌다 끼어든다(2026-12-17)
    manageApi.teamOverview(panelFilters)
      .then((nextOverview) => {
        if (!active) return;
        if (mismatch(nextOverview)) {
          setFilterModels(null);
          base.fail(scopeError, true);
          return;
        }
        base.success(nextOverview);
        const models = (nextOverview.by_model || []).map(row => row.model).filter(model => model !== "알 수 없음");
        setFilterModels(previous => panelFilters.model && previous ? previous : reconcileValueState(previous, models));
      })
      .catch(reason => {
        if (!active) return;
        if (denied(reason)) setFilterModels(null);
        base.fail(describeUsageError(reason), denied(reason));
      })
      .finally(() => active && setLoading(false));
    return () => { active = false; };
    // panelFilters: 기간을 '전체 적용'으로 켜거나 범위를 바꾸면 표·통계도 다시 읽는다.
  }, [overviewKey, panelFilters, reloadSignal, showTable]);

  useEffect(() => {
    if (!drillTargetKey) return;
    if (showTable) return; // 판에 가려진 동안은 읽지 않는다(L3-4)
    let active = true;
    manageApi.teamOverview({
      ...panelFilters,
      creatorUid: selectedCreatorFilter,
      projectId: selectedProjectFilter,
    })
      .then((response) => {
        if (!active) return;
        if (mismatch(response)) drill.fail(scopeError, true);
        else drill.success(response);
      })
      .catch(reason => {
        if (active) drill.fail("선택한 사용량을 불러오지 못했습니다.", denied(reason));
      });
    return () => { active = false; };
    // reloadSignal: 같은 드릴 대상을 주기 재조회 — 성공 시 같은 표시 키로 교체되므로
    // 재조회 중에도 이전 스냅샷이 계속 표시된다(깜빡임 없음).
  }, [drillDisplayKey, drillTargetKey, panelFilters, reloadSignal, selectedCreatorFilter, selectedProjectFilter, workspaceId, showTable]);

  // 기간·필터·워크스페이스가 바뀌면 이전 차트가 잘못된 데이터라 비우고 다시 그린다.
  // 반면 reloadSignal(30초 안전망)만 바뀐 재조회는 이전 데이터를 유지한 채 성공 시 교체 —
  // 매 주기 공백→재표시로 깜빡이던 문제 방지. 실패 시에도 이전 데이터 유지.
  const trendDisplayKey = JSON.stringify([
    baseScopeKey, chartModel, chartRange.bucket, chartRange.dateFrom, chartRange.dateTo,
    chartRange.timeFrom, chartRange.timeTo, selectedCreatorFilter, selectedProjectFilter,
  ]);
  const chart = useUsageResult<TeamBucket[]>(trendDisplayKey);
  const trend = chart.data;
  const drillError = drillTargetKey && errorText(drill.error);
  const error = [...new Set([errorText(base.error), errorText(workspaceResult.error), exportError,
    drillError, errorText(chart.error)].filter(Boolean))].join(" · ");
  useEffect(() => {
    if (showTable) return;
    let active = true;
    manageApi.teamTimeseries(chartRange.bucket, {
      workspaceId: workspaceId || undefined,
      dateFrom: chartRange.dateFrom,
      dateTo: chartRange.dateTo,
      timeFrom: chartRange.timeFrom,
      timeTo: chartRange.timeTo,
      model: chartModel || undefined,
      creatorUid: selectedCreatorFilter,
      projectId: selectedProjectFilter,
    })
      .then(response => {
        if (!active) return;
        if ("usage_scope" in response && response.usage_scope !== undefined && response.usage_scope !== scope) chart.fail(scopeError, true);
        else chart.success(response.buckets || []);
      })
      .catch(reason => { if (active) chart.fail("사용량 추이를 불러오지 못했습니다.", denied(reason)); });
    return () => { active = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [reloadSignal, trendDisplayKey, showTable]);

  const scopedOverview = overview && drillTargetKey ? drill.data : overview;
  const workerBreakdown = selectedProject ? scopedOverview : overview;
  const projectBreakdown = selectedWorker ? scopedOverview : overview;
  const workerModelIndex = useMemo(
    () => groupModelRows(workerBreakdown?.worker_models, (row) => row.creator_uid),
    [workerBreakdown?.worker_models],
  );
  const projectModelIndex = useMemo(
    () => groupModelRows(projectBreakdown?.project_models, (row) => row.project_id),
    [projectBreakdown?.project_models],
  );
  const workerModels = (uid: string | null) => workerModelIndex.get(uid) || [];
  const projectModels = (pid: string | null) => projectModelIndex.get(pid) || [];
  const displayedTrend = useMemo(
    () => trend ? fillUsageTrendBuckets(trend, chartRange) : [],
    [chartRange, trend],
  );
  const maxTrend = Math.max(0, ...displayedTrend.map((row) => row[chartMetric] || 0));
  const trendScaleMax = chartScaleMax(maxTrend);
  const trendScaleTicks = Array.from({ length: 5 }, (_, index) => (
    (trendScaleMax * (4 - index)) / 4
  ));
  const drillFailed = Boolean(drillError && !scopedOverview);
  const drillPending = Boolean(drillTargetKey && !scopedOverview && !drillFailed);
  const scopedModels = scopedOverview?.by_model || [];
  const scopedFolders = scopedOverview?.folder_efficiency || [];
  const maxModelCredits = Math.max(1, ...scopedModels.map((row) => row.credits));
  const modelCreditTotal = scopedModels.reduce((sum, row) => sum + row.credits, 0);
  const totals = scopedOverview?.totals;
  const selectedWorkspace = workspaces.find((item) => item.id === workspaceId);
  const workspaceLabels = workspaceCommandLabels(workspaces);
  const paginationScope = baseScopeKey;
  const detailPaginationScope = JSON.stringify([baseScopeKey, drillTargetKey]);
  // ★고른 축의 목록은 그대로 두고 **다른 축만 좁힌다**(2026-09-23, Jay 요청).
  //  멤버를 고르면 '프로젝트 사용량'이 그 멤버의 프로젝트별 사용량이 되고, 프로젝트를 고르면
  //  '멤버 사용량'이 그 프로젝트에 쓴 사람만 남는다. 고른 쪽 목록을 좁히면 다른 대상으로 갈아탈 수 없다.
  const memberRows = workerBreakdown?.by_worker || [];
  const projectRows = projectBreakdown?.by_project || [];
  const memberPage = useUsagePagination(memberRows, selectedProject ? detailPaginationScope : paginationScope);
  const projectPage = useUsagePagination(projectRows, selectedWorker ? detailPaginationScope : paginationScope);
  const modelPage = useUsagePagination(scopedModels, detailPaginationScope);
  const folderPage = useUsagePagination(scopedFolders, detailPaginationScope);

  const clearDrill = () => {
    setSelectedWorker(null);
    setSelectedProject(null);
  };

  const downloadCsv = (csv: string, filename: string) => {
    const blob = new Blob([csv], { type: "text/csv;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = filename;
    anchor.style.display = "none";
    document.body.append(anchor);
    anchor.click();
    anchor.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  const runExport = async (kind: "hf" | "detail") => {
    // 요약(overview)은 안 쓴다 — 화면 조건만 보낸다. 판이 열린 동안 요약을 안 읽어도(L3-4) 받을 수 있게(2026-12-17).
    if (exporting) return;
    const id = ++exportId.current;
    setExporting(kind);
    try {
      // ★화면에 보이는 조건 그대로 내보낸다(2026-09-23). 종전엔 워크스페이스만 보내
      //  기간·드릴·모델을 고르고 받은 CSV 가 화면 숫자와 달랐다.
      const filters = {
        ...panelFilters,
        creatorUid: selectedCreatorFilter,
        projectId: selectedProjectFilter,
      };
      if (kind === "hf") {
        const response = await manageApi.usageExport(filters);
        if (id !== exportId.current) return;
        downloadCsv(buildHfUsageCsv(response.rows || [], modelDisplayName), HF_USAGE_REPORT_FILENAME);
      } else {
        const response = await manageApi.usageDetailExport(filters);
        if (id !== exportId.current) return;
        downloadCsv(
          buildProjectDetailCsv(response.rows || [], modelDisplayName),
          PROJECT_DETAIL_REPORT_FILENAME,
        );
      }
      setExportError(""); // 보고서 실패 안내는 다시 받기에 성공한 뒤에만 지운다
    } catch (reason) {
      if (id !== exportId.current) return;
      setExportError(
        `${kind === "hf" ? "사용량 보고서" : "프로젝트 상세 보고서"}를 만들지 못했습니다. ${String(reason)}`,
      );
    } finally {
      if (id === exportId.current) setExporting("");
    }
  };
  // 다운로드 메뉴 — 보고서 2종을 아이콘 하나에서 고른다(한 번에 하나만 내려받는다).
  const [exportMenuOpen, setExportMenuOpen] = useState(false);
  useEscapeClose(() => setExportMenuOpen(false), exportMenuOpen);
  const pickExport = (kind: "hf" | "detail") => {
    setExportMenuOpen(false);
    void runExport(kind);
  };

  // 머리 고르기 [사용량 | 워크스페이스 | 상세] — 한 번에 하나(통일 시안, Jay 2026-12-16). 판을 여닫는 일은 종전 토글을 그대로 쓴다.
  const usageOn = !consoleOpen && !detailOpen;
  const viewSwitch = onToggleConsole || onToggleDetail ? (
    <div className="usage-view-switch" role="group" aria-label="보기">
      <button type="button" className={usageOn ? "on" : ""} aria-pressed={usageOn}
        onClick={() => { if (consoleOpen) onToggleConsole?.(); else if (detailOpen) onToggleDetail?.(); }}>
        사용량
      </button>
      {onToggleConsole ? (
        <button type="button" className={consoleOpen ? "on" : ""} aria-pressed={consoleOpen}
          title="워크스페이스 — 메인과 서브스페이스의 크레딧을 조율합니다"
          onClick={() => { if (!consoleOpen) onToggleConsole(); }}>
          워크스페이스
        </button>
      ) : null}
      {onToggleDetail ? (
        <button type="button" className={detailOpen ? "on" : ""} aria-pressed={detailOpen}
          title="프로젝트 상세 — 프로젝트 표와 에피소드·시퀀스"
          onClick={() => { if (!detailOpen) onToggleDetail(); }}>
          상세
        </button>
      ) : null}
    </div>
  ) : null;

  if (!showTable && !loading && !workspaces.length && !overview && !drillTargetKey && !periodAppliesToAll) {
    return (
      <section className="usage-dashboard usage-empty">
        <header className="usage-head">
          <h2>{mine ? "내 사용 현황" : "워크스페이스 사용 현황"}</h2>
          <div className="usage-actions">{viewSwitch}</div>
        </header>
        {error ? (
          // 조회 실패(권한·구버전 서버 404 등)를 "워크스페이스 없음"으로 위장하지 않는다.
          <p className="usage-error">{error}</p>
        ) : (
          <p>
            {mine
              ? "아직 보고된 내 기록이 없습니다. 에이전트가 연결·동기화되면 표시됩니다."
              : "아직 에이전트가 보고한 팀 워크스페이스가 없습니다. 멤버가 에이전트를 한 번 동기화하면 표시됩니다."}
          </p>
        )}
      </section>
    );
  }

  return (
    <section className="usage-dashboard">
      <header className="usage-head">
        <div className="usage-title">
          <span className={`usage-avatar${selectedWorkspace ? "" : " all"}`}>{(selectedWorkspace?.name || "전체").slice(0, 1).toUpperCase()}</span>
          <div>
            <WorkspacePicker
              workspaces={workspaces}
              labels={workspaceLabels}
              value={workspaceId}
              onChange={(id) => onWorkspaceIdChange?.(id)}
            />
            <p>
              {`${mine ? "내 기록" : `멤버 ${n(selectedWorkspace?.member_count ?? totals?.workers ?? 0)}명`} · ${periodAppliesToAll ? chartRange.label : "전체 기간"}`}
              {selectedWorker ? ` · 인원: ${selectedWorker.creator_name || "이름 없는 멤버"}` : selectedProject ? ` · 프로젝트: ${selectedProject.project_name || "미분류"}` : ""}
            </p>
            {/* 워크스페이스 판은 생성 기록이 아니라 크레딧 조율이라 출처 줄을 숨긴다 */}
            {consoleOpen ? null : (
              <p className="work-source-label">
                {`${t("MV 생성 기록 기준")} · ${mine ? "내 기록만 · 삭제분 포함" : "팀 에이전트 자동 보고"}`}
                {totals?.estimated_count ? (
                  <span title="실제 차감액이 확인되지 않은 생성물 수 — 견적값이 있으면 그 값으로 합산됩니다">
                    {` · 실제 크레딧 미확인 ${n(totals.estimated_count)}건`}
                  </span>
                ) : null}
              </p>
            )}
          </div>
        </div>
        <div className="usage-actions">
          {viewSwitch}
          <div className="usage-export-wrap">
            <button
              type="button"
              className={"usage-icon-button" + (exportMenuOpen ? " on" : "")}
              onClick={() => setExportMenuOpen((open) => !open)}
              disabled={Boolean(exporting)}
              title={exporting ? "내려받는 중" : "보고서 내려받기"}
              aria-label="보고서 내려받기"
              aria-haspopup="menu"
              aria-expanded={exportMenuOpen}
            >
              <DownloadIcon />
            </button>
            {exportMenuOpen ? (
              <>
                <div className="work-pop-backdrop" onClick={() => setExportMenuOpen(false)} />
                <div className="usage-export-menu" role="menu">
                  {/* ★무엇이 담기는지 먼저 적는다(2026-09-23, Codex 코드 리뷰): 화면에서 기간·멤버를 고르고
                      받은 CSV 가 다른 범위였던 적이 있다. 지금 나가는 조건을 그대로 보여 준다. */}
                  <div className="usage-export-scope">
                    {`담기는 범위 · ${periodAppliesToAll ? chartRange.label : "전체 기간"}`}
                    {selectedWorker ? ` · 인원 ${selectedWorker.creator_name || "이름 없는 멤버"}` : ""}
                    {selectedProject ? ` · 프로젝트 ${selectedProject.project_name || "미분류"}` : ""}
                    {periodAppliesToAll && chartModel ? ` · 모델 ${modelDisplayName(chartModel)}` : ""}
                    {!periodAppliesToAll ? " (기간을 담으려면 아래 차트의 '전체 적용'을 켜세요)" : ""}
                  </div>
                  <button type="button" role="menuitem" onClick={() => pickExport("hf")}>
                    <b>Export usage report</b>
                    <span>힉스필드 멤버 사용량 보고서와 같은 모양(날짜·멤버·모델 합계)</span>
                  </button>
                  <button type="button" role="menuitem" onClick={() => pickExport("detail")}>
                    <b>프로젝트 상세 보고서</b>
                    <span>생성물 한 건이 한 줄 — 프로젝트·에피소드·컷·작성자·크레딧·생성 소요시간</span>
                  </button>
                </div>
              </>
            ) : null}
          </div>
        </div>
      </header>

      {showTable ? tableSlot : null}

      {error && <div className="usage-error">{error}</div>}
      {!showTable && loading && !overview ? <div className="usage-loading">사용량 계산 중</div> : null}
      {!showTable && mine && overview && totals && !totals.count ? (
        <div className="usage-scope-note">아직 보고된 내 기록이 없습니다. 에이전트가 연결·동기화되면 표시됩니다.</div>
      ) : null}
      {!showTable && !overview && base.error && periodAppliesToAll ? (
        <button type="button" onClick={() => setPeriodAppliesToAll(false)}>{t("전체 적용 해제")}</button>
      ) : null}
      {!showTable && !filterModels && drillTargetKey ? <DrillLabel project={selectedProject} worker={selectedWorker} onClear={clearDrill} /> : null}
      {!showTable && filterModels ? (
        <div className="usage-body">
          {totals && scopedOverview ? <div className="usage-overview">
            <UsageCreditRing
              rows={scopedOverview.by_output_type || []}
              outputModels={scopedOverview.output_models || []}
              fallbackModels={scopedOverview.by_model || []}
              totalCredits={totals.credits}
            />
            <div className="usage-stat-grid">
              <div>
                <span>총 생성</span><strong>{n(totals.count)}</strong>
                {mine ? <em>생성 시간 합 {fmtElapsed(totals.elapsed_seconds)}</em> : null}
              </div>
              <div className="share">
                <span>공유</span><strong>{sharedText(totals.shared_count)}</strong>
                {totals.shared_count != null ? <em>생성의 {percent(totals.shared_count, totals.count)}%</em> : null}
              </div>
              <div>
                <span>최종 선택</span><strong>{n(totals.final_count)}</strong>
                <em>생성의 {percent(totals.final_count, totals.count)}%</em>
              </div>
              {mine
                ? <div><span>프로젝트</span><strong>{n(totals.projects)}</strong></div>
                : (
                  // 머리의 '멤버 N명'은 공간 멤버, 여기는 생성 기록이 있는 사람 — 두 수가 달라 보이던 혼동을 한 칸에 함께 적는다
                  <div>
                    <span>생성한 멤버</span>
                    <strong>{n(totals.workers)}{selectedWorkspace?.member_count ? <small> / {n(selectedWorkspace.member_count)}명</small> : null}</strong>
                    <em>1인 평균 {totals.workers ? n(totals.count / totals.workers) : "0"}개</em>
                  </div>
                )}
              <div><span>사용 모델</span><strong>{n(totals.models)}</strong></div>
              <div><span>생성당 평균 크레딧</span><strong>{totals.count ? credits(totals.credits / totals.count) : "0"}</strong></div>
            </div>
          </div> : null}

          {/* 거래 원장 — 실제로 오간 크레딧. ★위 고리·격자(생성물 집계)와 **더하면 안 된다**:
              저쪽은 생성물별 실제 또는 견적이고 이쪽은 거래 기록이다. **환불은 여기서만 반영된다**
              (어느 생성물의 환불인지 알 수 없어 개별 귀속은 포기했다 — 480크레딧 중 유일하게
              후보가 하나뿐인 환불이 97크레딧어치였다 — 거래 후보 분석 기준). 프로젝트·작업자를 고르면 **선택 즉시** 숨긴다:
              상단 카드는 드릴 응답이 아니라 기본 overview 를 읽어서, 서버가 주는 null 만으로는
              안 사라진다(코덱스 리뷰). */}
          {!drillTargetKey && overview?.ledger ? (
            <div className="usage-card">
              <div className="usage-card-head">
                <h3>{mine ? "내 거래" : "팀 거래"} 사용 현황</h3>
                <span>수집된 거래 기준</span>
              </div>
              {/* 공간을 몰라 합계에 못 넣은 거래는 넷째 칸으로 — 그 공간 것이라는 뜻이 아니라 '위 합계에 안 듦'을 함께 적는다 */}
              <div className={`usage-stat-grid usage-ledger-grid${overview.ledger.unknown_workspace?.count ? " cols-4" : ""}`}>
                <div><span>크레딧 사용</span><strong>{credits(overview.ledger.spend)}</strong></div>
                <div>
                  <span>크레딧 환불</span>
                  <strong>{overview.ledger.refund ? `−${credits(overview.ledger.refund)}` : "0"}</strong>
                </div>
                <div><span>크레딧 순사용</span><strong>{credits(overview.ledger.net)}</strong></div>
                {overview.ledger.unknown_workspace && overview.ledger.unknown_workspace.count > 0 ? (
                  <div className="warn">
                    <span>공간 미확인 거래</span>
                    <strong>{credits(overview.ledger.unknown_workspace.spend)}</strong>
                    <em>
                      {n(overview.ledger.unknown_workspace.count)}건 · 환불 {credits(overview.ledger.unknown_workspace.refund)} · 위 합계에 안 듦
                    </em>
                  </div>
                ) : null}
              </div>
            </div>
          ) : null}

          {/* 크레딧 풀·그룹 한도·잔액 추이 — 고리·통계 격자 바로 아래(Jay 2026-09-10). 워크스페이스를 고른 때만. */}
          <CreditPoolSection
            scope={scope}
            workspaceId={workspaceId || undefined}
            reloadSignal={reloadSignal}
            focusMember={selectedWorker ? { uid: selectedWorker.creator_uid, name: selectedWorker.creator_name } : null}
          />

          {overview && <div className={`usage-two-columns${mine ? " single" : ""}`}>
            {/* 일반 멤버는 본인 한 명뿐이라 멤버 카드를 빼고 모델 카드를 한 줄 전체로 */}
            {!mine && (
            <div className="usage-card">
              <div className="usage-card-head">
                <h3>멤버 사용량</h3>
                {selectedProject ? <DrillLabel project={selectedProject} worker={null} onClear={clearDrill} /> : null}
                <span>{memberRows.length}명</span>
              </div>
              <div className="usage-table-scroll">
                <table className="usage-table usage-metrics">
                  <thead><tr><th>멤버</th><th><Metric>생성</Metric></th><th className="share"><Metric>공유</Metric></th><th><Metric>최종</Metric></th><th className="group-left">크레딧</th></tr></thead>
                  <tbody>{memberPage.items.map((row) => (
                    <tr key={row.creator_uid || "unknown"} onClick={() => { setSelectedWorker(row); setSelectedProject(null); }}>
                      <td>{shortName(row.creator_name, "이름 없는 멤버")}</td>
                      <td><Metric><HoverMetric value={row.count} rows={workerModels(row.creator_uid)} metric="count" /></Metric></td>
                      <td className="share"><Metric pct={row.shared_count ? percent(row.shared_count, row.count) : null}>{sharedText(row.shared_count)}</Metric></td>
                      <td className={row.final_count ? "final" : "zero"}><Metric pct={row.final_count ? percent(row.final_count, row.count) : null}>{n(row.final_count)}</Metric></td>
                      <td className="group-left"><HoverMetric value={row.credits} rows={workerModels(row.creator_uid)} metric="credits" /></td>
                    </tr>
                  ))}</tbody>
                </table>
              </div>
              <UsagePagination
                label="멤버 사용량"
                page={memberPage.page}
                pageSize={memberPage.pageSize}
                totalPages={memberPage.totalPages}
                onPageChange={memberPage.setPage}
                onPageSizeChange={memberPage.setPageSize}
              />
            </div>
            )}
            <div className="usage-card">
              <div className="usage-card-head">
                <div><h3>모델 크레딧</h3><DrillLabel project={selectedProject} worker={selectedWorker} onClear={clearDrill} /></div>
              </div>
              <div className="usage-model-list">
                {drillPending && <div className="usage-inline-state">선택한 사용량 계산 중</div>}
                {drillFailed && <div className="usage-inline-state error">{drillError}</div>}
                {!drillPending && !drillFailed && modelPage.items.map((row) => (
                  <HoverDetail
                    key={row.model}
                    className="usage-model-row"
                    detail={(
                      <>
                        <strong className="usage-tooltip-title">{modelDisplayName(row.model)}</strong>
                        <span><b>크레딧</b><em>{credits(row.credits)}</em></span>
                        <span><b>전체의</b><em>{percent(row.credits, modelCreditTotal)}%</em></span>
                        <span><b>생성 수</b><em>{n(row.count)}개</em></span>
                        <span><b>생성당</b><em>{row.count ? credits(row.credits / row.count) : "0"} 크레딧</em></span>
                      </>
                    )}
                  >
                    <span>{modelDisplayName(row.model)}</span><i><b style={{ width: `${(row.credits / maxModelCredits) * 100}%` }} /></i>
                    <em>{credits(row.credits)}</em><small>{percent(row.credits, modelCreditTotal)}%</small>
                  </HoverDetail>
                ))}
                {!drillPending && !drillFailed && !modelPage.items.length && (
                  <div className="usage-inline-state">표시할 모델 사용량이 없습니다.</div>
                )}
              </div>
              <UsagePagination
                label="모델 크레딧"
                page={modelPage.page}
                pageSize={modelPage.pageSize}
                totalPages={modelPage.totalPages}
                onPageChange={modelPage.setPage}
                onPageSizeChange={modelPage.setPageSize}
              />
            </div>
          </div>}

          {overview && <div className="usage-two-columns">
            <div className="usage-card">
              <div className="usage-card-head">
                <h3>프로젝트 사용량</h3>
                {selectedWorker ? <DrillLabel project={null} worker={selectedWorker} onClear={clearDrill} /> : null}
                <span>{projectRows.length}개</span>
              </div>
              <div className="usage-table-scroll">
                <table className="usage-table usage-metrics">
                  <thead><tr><th>프로젝트</th><th><Metric>생성</Metric></th><th className="share"><Metric>공유</Metric></th><th><Metric>최종</Metric></th><th className="group-left">크레딧</th></tr></thead>
                  <tbody>{projectPage.items.map((row) => (
                    <tr key={row.project_id || "none"} onClick={() => { setSelectedProject(row); setSelectedWorker(null); }}>
                      <td>{shortName(row.project_name, "미분류")}</td>
                      <td><Metric><HoverMetric value={row.count} rows={projectModels(row.project_id)} metric="count" /></Metric></td>
                      <td className="share"><Metric pct={row.shared_count ? percent(row.shared_count, row.count) : null}>{sharedText(row.shared_count)}</Metric></td>
                      <td className={row.final_count ? "final" : "zero"}><Metric pct={row.final_count ? percent(row.final_count, row.count) : null}>{n(row.final_count)}</Metric></td>
                      <td className="group-left"><HoverMetric value={row.credits} rows={projectModels(row.project_id)} metric="credits" /></td>
                    </tr>
                  ))}</tbody>
                </table>
              </div>
              <UsagePagination
                label="프로젝트 사용량"
                page={projectPage.page}
                pageSize={projectPage.pageSize}
                totalPages={projectPage.totalPages}
                onPageChange={projectPage.setPage}
                onPageSizeChange={projectPage.setPageSize}
              />
            </div>
            <div className="usage-card">
              <div className="usage-card-head">
                <div><h3>Yield</h3><DrillLabel project={selectedProject} worker={selectedWorker} onClear={clearDrill} /></div>
              </div>
              <div className="usage-table-scroll">
                <table className="usage-table usage-folder-table">
                  <thead><tr>
                    <th>프로젝트</th><th>에피소드</th><th>시퀀스</th><th>생성</th><th className="share">공유</th><th>최종</th>
                    <th className="group-left share">공유 %</th><th>최종 %</th>
                  </tr></thead>
                  <tbody>
                    {drillPending && <tr><td colSpan={8} className="usage-inline-state">선택한 사용량 계산 중</td></tr>}
                    {drillFailed && <tr><td colSpan={8} className="usage-inline-state error">{drillError}</td></tr>}
                    {!drillPending && !drillFailed && folderPage.items.map((row) => {
                      const levels = splitUsageFolderPath(row.folder_path);
                      return (
                        <tr key={`${row.project_id || "none"}:${row.folder_path}`}>
                          <td>{shortName(row.project_name, "미분류")}</td>
                          <td>{shortName(row.episode, levels.episode)}</td>
                          <td>{shortName(row.scene, levels.scene)}</td>
                          <td>{n(row.count)}</td>
                          <td className="share">{sharedText(row.shared_count)}</td>
                          <td className={row.final_count ? "" : "zero"}>{n(row.final_count)}</td>
                          <td className="group-left"><RatePill part={row.shared_count} total={row.count} kind="share" /></td>
                          <td><RatePill part={row.final_count} total={row.count} kind="final" rate={row.yield_percent ?? row.final_rate_tenths * 10} /></td>
                        </tr>
                      );
                    })}
                    {!drillPending && !drillFailed && !folderPage.items.length && (
                      <tr><td colSpan={8} className="usage-inline-state">표시할 Yield 데이터가 없습니다.</td></tr>
                    )}
                  </tbody>
                </table>
              </div>
              <UsagePagination
                label="Yield"
                page={folderPage.page}
                pageSize={folderPage.pageSize}
                totalPages={folderPage.totalPages}
                onPageChange={folderPage.setPage}
                onPageSizeChange={folderPage.setPageSize}
              />
            </div>
          </div>}

          <div className="usage-card usage-chart-card">
            <div className="usage-card-head">
              <div><h3>기간별 사용량</h3><DrillLabel project={selectedProject} worker={selectedWorker} onClear={clearDrill} /></div>
              <div className="usage-chart-filters">
                <UsagePeriodPicker
                  unit={chartPeriodUnit}
                  anchorDate={chartAnchorDate}
                  onUnitChange={setChartPeriodUnit}
                  onDateChange={setChartAnchorDate}
                />
                {/* 켜면 위쪽 표·통계와 내려받는 CSV 도 이 기간만 본다. 기본은 꺼짐(표는 전 기간). */}
                <label className="usage-period-all" title="켜면 위 표·통계·내려받기도 이 기간만 봅니다">
                  <input
                    type="checkbox"
                    checked={periodAppliesToAll}
                    onChange={(event) => setPeriodAppliesToAll(event.target.checked)}
                  />
                  전체 적용
                </label>
                <select value={chartModel} onChange={(event) => setChartModel(event.target.value)} aria-label="그래프 모델 필터">
                  <option value="">모든 모델</option>
                  {filterModels.map((model) => (
                    <option key={model} value={model}>{modelDisplayName(model)}</option>
                  ))}
                </select>
                <div className="usage-segmented">
                  <button className={chartMetric === "credits" ? "on" : ""} onClick={() => setChartMetric("credits")}>크레딧</button>
                  <button className={chartMetric === "count" ? "on" : ""} onClick={() => setChartMetric("count")}>생성 수</button>
                </div>
              </div>
            </div>
            <div className={`usage-chart unit-${chartPeriodUnit}`}>
              <div className="usage-chart-scale" aria-hidden="true">
                {trendScaleTicks.map((tick, index) => (
                  <div key={`${index}-${tick}`}>
                    <span>{trendScaleMax
                      ? (chartMetric === "credits" ? credits(tick) : n(tick))
                      : index === trendScaleTicks.length - 1 ? "0" : ""}</span>
                    <i />
                  </div>
                ))}
              </div>
              <div className="usage-chart-bars">
                {displayedTrend.map((row, index) => {
                  const value = row[chartMetric] || 0;
                  const day = dayInfo(row.bucket);
                  const label = formatUsageTrendBucket(row.bucket, chartPeriodUnit);
                  // 막대 하나 = 한 칸 — 값은 늘 보이고, 올리면 크레딧·생성 수·생성당·기간 누적
                  const running = displayedTrend.slice(0, index + 1).reduce((sum, item) => sum + (item.credits || 0), 0);
                  return (
                    <HoverDetail
                      key={row.bucket}
                      className={`usage-chart-col${day?.today ? " today" : ""}${day?.future ? " future" : ""}`}
                      detail={(
                        <>
                          <strong className="usage-tooltip-title">{day ? `${row.bucket.slice(5, 7).replace(/^0/, "")}월 ${row.bucket.slice(8, 10).replace(/^0/, "")}일 (${day.weekday})` : label}{day?.today ? " · 오늘" : ""}</strong>
                          <span><b>크레딧</b><em>{credits(row.credits || 0)}</em></span>
                          <span><b>생성 수</b><em>{n(row.count || 0)}개</em></span>
                          <span><b>생성당 크레딧</b><em>{row.count ? credits((row.credits || 0) / row.count) : "—"}</em></span>
                          <span><b>기간 누적</b><em>{credits(running)} 크레딧</em></span>
                        </>
                      )}
                    >
                      <span>{value ? (chartMetric === "credits" ? credits(value) : n(value)) : ""}</span>
                      <i style={{ height: `${trendScaleMax ? Math.max(value ? 3 : 0, (value / trendScaleMax) * 100) : 0}%` }} />
                      <em>
                        {showUsageTrendLabel(chartPeriodUnit, index, displayedTrend.length) ? label : ""}
                        {day && chartPeriodUnit === "week" ? <small>{day.today ? "오늘" : day.weekday}</small> : null}
                      </em>
                    </HoverDetail>
                  );
                })}
                {trend && !trend.length && <div className="usage-no-data">선택 기간에 사용 기록이 없습니다.</div>}
              </div>
            </div>
          </div>

        </div>
      ) : null}
    </section>
  );
}
