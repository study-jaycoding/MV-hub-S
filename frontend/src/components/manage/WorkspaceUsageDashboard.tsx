import { useT } from "../../lib/i18n";
import { Fragment, type ReactNode, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { WorkspacePicker } from "./WorkspacePicker";
import { createPortal } from "react-dom";
import { fmtElapsed } from "../../lib/format";
import { formatCredits, roundCredits } from "../../lib/formatCredits";
import { isHttpStatus, subscribeAuthToken } from "../../lib/http";
import { getAccountNamespace, getConnectionKey, subscribeAccountContext } from "../../lib/accountScope";
import { useEscapeClose } from "../../lib/useEscapeClose";
import {
  manageApi,
  type PickedModelRow,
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
import { USAGE_PAGE_SIZES } from "../../lib/usagePagination";
import { groupModelRows } from "../../lib/usageModelIndex";
import { folderCardLines, type FolderPart, type MemberFolderView, memberFolderView } from "../../lib/memberFolders";
import { type ModelPart, modelPartName, modelParts, reserveTableColors, tableSlots } from "../../lib/modelColors";
import { reconcileValueState } from "../../lib/stateReconciliation";
import { workspaceCommandLabels } from "../../lib/workspaceCommand";
import {
  averageCredits,
  fillUsageTrendBuckets,
  getUsagePeriodRange,
  type UsagePeriodUnit,
} from "../../lib/usagePeriod";
import type { WorkspaceOption } from "../../types";
import { CalendarIcon } from "./CalendarPanel";
import { UsagePeriodPicker } from "./UsagePeriodPicker";
import { Cell, CreditPoolSection } from "./CreditPoolSection";
import { GroupChip, GroupLimitTable, PickButton, pickClass } from "./GroupLimitTable";
import { type TrendTop, UsageTrendChart } from "./UsageTrendChart";
import { useCreditPlan } from "./useCreditPlan";
import { accumulateByPeriod, isSharedLimit, periodStartDay, periodUsageLabel, projectDepletion, todayLocal } from "../../lib/creditPlan";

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

function creditShare(part: number, total: number) {
  return total > 0 && part >= 0 && part <= total ? `${percent(part, total)}%` : "—";
}

function basisLabel(basis: TeamOverview["credit_basis"]) {
  if (basis === "api") return "힉스필드 순사용 기준";
  if (basis === "mixed") return "일부 기간이나 계정은 MV 생성 기록으로 계산했습니다.";
  if (basis === "facts") return "MV 생성 기록으로 계산했습니다.";
  return "";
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

/** 이름 있는 줄 중 크레딧을 가장 많이 쓴 하나 — 미분류·미연결 묶음은 이름이 아니라서 뺀다 */
function topRow<T extends { credits: number }>(rows: T[] | undefined, named: (row: T) => unknown): T | undefined {
  return rows?.reduce<T | undefined>((best, row) => named(row) && row.credits > (best?.credits ?? 0) ? row : best, undefined);
}

// 막대 + 값 — count 를 주면 '개수 | 막대 | %'(개수 끝·% 끝이 줄마다 맞는다)
function RateBar({ percent: width, count, tone = "", parts, children }: { percent: number; count?: ReactNode; tone?: string; parts?: ModelPart[]; children?: ReactNode }) {
  return (
    <span className={`uv-rate ${tone}`}>
      {count != null ? <em className="cnt">{count}</em> : null}
      <i><b style={{ width: `${Math.min(100, Math.max(0, width))}%` }}>
        {parts?.map((part) => <u key={part.model} style={{ flexGrow: part.value, background: part.color }} />)}
      </b></i>
      {children != null ? <em>{children}</em> : null}
    </span>
  );
}

// 공유·최종 칸 — 0 도 '0 0.0%' 로 적고 흐리게만 한다. 옛 서버(shared_count 없음)는 '—'
function CountRate({ part, total }: { part: number | undefined; total: number }) {
  const dim = part ? undefined : "mtable-dim";
  return <><span className={dim}>{sharedText(part)}</span><small className={dim}>{part == null ? "" : `${percent(part, total)}%`}</small></>;
}

// 올리면 막대가 모델 색으로 나뉘고 모델별 개수 카드가 뜬다(Jay 2026-12-23 시안). 모델 수를 안 주는 옛 서버면 막대만.
function ShareCell({ part, total, tone, rate, name, models }: {
  part: number | undefined; total: number; tone?: string; rate?: number; name: string; models?: PickedModelRow[];
}) {
  const tooltipId = useId();
  const cellRef = useRef<HTMLSpanElement>(null);
  const [triggerRect, setTriggerRect] = useState<DOMRect | null>(null);
  const open = triggerRect != null;
  const show = () => setTriggerRect(cellRef.current?.getBoundingClientRect() ?? null);
  useEffect(() => {
    if (!open) return;
    window.addEventListener("scroll", show, true); // 표를 굴려도 카드가 칸을 따라간다
    window.addEventListener("resize", show);
    return () => { window.removeEventListener("scroll", show, true); window.removeEventListener("resize", show); };
  }, [open]);
  if (part == null) return <span className="mtable-dim">—</span>;
  const value = rate ?? (total ? (part / total) * 100 : 0), dim = part ? undefined : "mtable-dim";
  const bar = (parts?: ModelPart[]) => (
    <RateBar percent={value} tone={tone} parts={parts} count={<span className={dim}>{n(part)}</span>}><span className={dim}>{value.toFixed(1)}%</span></RateBar>
  );
  if (!part || !models?.length) return bar();
  const parts = triggerRect ? modelParts(models.map((row) => ({ model: row.model, value: tone === "share" ? row.shared_count : row.final_count })), tableSlots) : [];
  return (
    <span ref={cellRef} className="uv-models" tabIndex={0} aria-describedby={open ? tooltipId : undefined}
      onMouseEnter={show} onFocus={show}
      onBlur={(event) => { if (!event.currentTarget.matches(":hover")) setTriggerRect(null); }}
      onMouseLeave={(event) => { if (!event.currentTarget.matches(":focus-visible")) setTriggerRect(null); }}>
      {bar(parts)}
      {triggerRect ? (
        <TooltipPortal id={tooltipId} triggerRect={triggerRect} layoutKey={parts.length} className="uv-tip">
          <strong className="uv-tip-value">{n(part)}개</strong>
          <div className="uv-tip-date"><b>{name}</b>{` ${tone === "share" ? "공유" : "최종"} · 생성 ${n(total)}개의 ${value.toFixed(1)}%`}</div>
          <div className="uv-tip-models">
            {parts.map((item) => <p key={item.model}><i style={{ background: item.color }} /><b>{modelPartName(item)}</b><em>{n(item.value)}개</em></p>)}
          </div>
        </TooltipPortal>
      ) : null}
    </span>
  );
}

// 멤버 막대 — 폴더(프로젝트)별 조각. 막대 자리 아무 데나 올리면 어디에 얼마인지, 조각에 올리면 그 줄만 또렷하다(Jay 2026-12-23 시안).
function MemberCreditBar({ width, name, folder, total, parts }: { width: number; name: string; folder: string; total: number; parts: FolderPart[] }) {
  const tooltipId = useId();
  const cellRef = useRef<HTMLSpanElement>(null);
  const [triggerRect, setTriggerRect] = useState<DOMRect | null>(null);
  const [active, setActive] = useState<string | null>(null);
  const open = triggerRect != null;
  const show = () => setTriggerRect(cellRef.current?.getBoundingClientRect() ?? null);
  const hide = () => { setTriggerRect(null); setActive(null); };
  useEffect(() => {
    if (!open) return;
    window.addEventListener("scroll", show, true);
    window.addEventListener("resize", show);
    return () => { window.removeEventListener("scroll", show, true); window.removeEventListener("resize", show); };
  }, [open]);
  const drawn = parts.filter((part) => part.value > 0), sum = drawn.reduce((all, part) => all + part.value, 0);
  // 막대는 얇아 세로로는 칸 어디든 받고, 가로 자리로 조각을 찾는다
  const point = (x: number) => {
    const bar = cellRef.current?.querySelector("b");
    const index = bar && x <= bar.getBoundingClientRect().right ? [...bar.children].findIndex((item) => {
      const rect = item.getBoundingClientRect();
      return x >= rect.left && x <= rect.right;
    }) : -1;
    setActive(drawn[index]?.key ?? null);
  };
  const lines = open ? folderCardLines(parts, active) : [];
  const dim = (key: string) => active != null && active !== key ? "uv-dim" : undefined;
  return (
    <span ref={cellRef} className="uv-models uv-split" tabIndex={0} aria-describedby={open ? tooltipId : undefined}
      onMouseEnter={show} onMouseMove={(event) => point(event.clientX)} onFocus={show} onBlur={hide}
      onMouseLeave={(event) => { if (event.currentTarget.matches(":focus-visible")) setActive(null); else hide(); }}>
      <span className="uv-rate"><i><b style={{ width: `${Math.min(100, Math.max(0, width))}%`, gap: drawn.length > 50 ? 0 : undefined }}>
        {drawn.map((part) => <u key={part.key} className={dim(part.key)} style={{ flexGrow: (part.value / sum) * 100, background: part.color }} />)}
      </b></i></span>
      {triggerRect ? (
        <TooltipPortal id={tooltipId} triggerRect={triggerRect} layoutKey={lines.length} className="uv-tip">
          <strong className="uv-tip-value">{credits(total)} 크레딧</strong>
          <div className="uv-tip-date"><b>{name}</b>{folder ? ` · ${folder}` : ""}</div>
          <div className="uv-tip-models">
            {lines.map((part) => (
              <p key={part.key} className={dim(part.key)}><i style={{ background: part.color }} /><b>{part.name}</b><em>{credits(part.value)}</em><small>{creditShare(part.value, total)}</small></p>
            ))}
          </div>
        </TooltipPortal>
      ) : null}
    </span>
  );
}

/** 프로젝트 줄 = 그 프로젝트 폴더들의 모델별 수를 더한 것. 하나라도 모델 수가 없으면(옛 서버) 없음. */
function sumPickedModels(folders: { models?: PickedModelRow[] }[]): PickedModelRow[] | undefined {
  const sums = new Map<string, PickedModelRow>();
  for (const { models } of folders) {
    if (!models) return undefined;
    for (const row of models) {
      const sum = sums.get(row.model) ?? { model: row.model, final_count: 0, shared_count: 0 };
      sums.set(row.model, { ...sum, final_count: sum.final_count + row.final_count, shared_count: sum.shared_count + row.shared_count });
    }
  }
  return [...sums.values()];
}

/** 'YYYY-MM-DD' 둘 → '12.01 ~ 12.31' */
function dayRange(from: string, to: string): string {
  return `${from.slice(5).replace("-", ".")} ~ ${to.slice(5).replace("-", ".")}`;
}

function shortName(value: string | null | undefined, fallback: string): string {
  return (value || "").trim() || fallback;
}

// 마우스를 올린 칸 위(자리가 없으면 아래)에 띄우는 정보 창 틀 — 모델별·멤버별 정보 창이 같이 쓴다.
function TooltipPortal({
  id,
  triggerRect,
  layoutKey = 0,
  className = "",
  children,
}: {
  id: string;
  triggerRect: DOMRect;
  layoutKey?: number; // 열린 채 내용 줄 수가 바뀌면 위치를 다시 잰다
  className?: string;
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
      className={`usage-tooltip usage-tooltip-portal ${className}`}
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
  share: number | null;
  onActive: (key: OutputCreditCategory["key"] | null) => void;
}) {
  const tooltipId = useId();
  const [triggerRect, setTriggerRect] = useState<DOMRect | null>(null);
  const showTooltip = (element: HTMLElement) => { setTriggerRect(element.getBoundingClientRect()); onActive(row.key); };
  const hideTooltip = () => { setTriggerRect(null); onActive(null); };

  return (
    <button
      type="button"
      className={`${ringActive || triggerRect ? "on" : ""}${row.count === 0 && !row.credits ? " empty" : ""}`}
      aria-label={`${row.label} 모델별 상세 · 총 ${n(row.count)}개 · ${credits(row.credits)} 크레딧`}
      aria-describedby={triggerRect ? tooltipId : undefined}
      onMouseEnter={(event) => showTooltip(event.currentTarget)}
      onMouseLeave={hideTooltip}
      onFocus={(event) => showTooltip(event.currentTarget)}
      onBlur={hideTooltip}
    >
      <i style={{ background: row.color }} /><span>{row.label}</span><b>{credits(row.credits)}</b><em>{share == null ? "—" : `${(share * 100).toFixed(1)}%`}</em>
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
  const showShare = creditTotal > 0 && categories.every(row => row.credits >= 0);
  const active = categories.find((row) => row.key === activeKey) || null;
  const radius = 73;
  const circumference = 2 * Math.PI * radius;
  // 끝의 소수 한두 자리만 뗀다 — 천 단위(세 자리)에 점을 쓰는 언어도 안전
  const [, whole, decimals] = credits(active ? active.credits : totalCredits).match(/^(.*?)([.,٫]\p{Nd}{1,2})?$/u)!;
  let cursor = 0;
  const segments = categories.map((row) => {
    const share = showShare ? row.credits / creditTotal : 0;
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
          <strong>{whole}{decimals && <small>{decimals}</small>}</strong>
          <span className={active ? "active" : ""}>{active ? `${active.label} ${showShare ? creditShare(active.credits, creditTotal) : "—"}` : "사용 크레딧"}</span>
        </div>
      </div>
      <div className="usage-type-legend">
        {segments.map(({ row, share }) => (
          <OutputLegendButton
            key={row.key}
            row={row}
            models={modelsByCategory[row.key]}
            ringActive={activeKey === row.key}
            share={showShare ? share : null}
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

/** 프로젝트 표의 한 줄(프로젝트·에피소드/시퀀스 공용) 숫자 칸 */
function ProjectCells({ row, total, models, rate, name, picked }: {
  row: Pick<TeamProjectRow, "count" | "credits" | "final_count" | "shared_count">;
  total: number;
  models: ModelTooltipRow[];
  rate?: number;
  name: string;
  picked?: PickedModelRow[];
}) {
  return (
    <>
      <td className="num"><HoverMetric value={row.count} rows={models} metric="count" /></td>
      <td><ShareCell part={row.shared_count} total={row.count} tone="share" name={name} models={picked} /></td>
      <td><ShareCell part={row.final_count} total={row.count} rate={rate} name={name} models={picked} /></td>
      <td className="num"><HoverMetric value={row.credits} rows={models} metric="credits" /></td>
      <td className="num mtable-dim">{creditShare(row.credits, total)}</td>
    </>
  );
}

function ProjectUsageTable({ overview, selected, onPick }: { overview: TeamOverview; selected: string | null; onPick: (row: TeamProjectRow) => void }) {
  const [open, setOpen] = useState<Record<string, boolean>>({});
  const models = useMemo(() => groupModelRows(overview.project_models, (row) => row.project_id), [overview.project_models]);
  // 서버는 빈 글자와 없음(NULL)을 다른 줄로 준다 — 폴더도 따로 붙여야 합이 맞는다
  const foldersOf = useMemo(() => {
    const map = new Map<string, NonNullable<TeamOverview["folder_efficiency"]>>();
    for (const folder of overview.folder_efficiency || []) {
      const key = folder.project_id ?? "__none__", list = map.get(key);
      if (list) list.push(folder); else map.set(key, [folder]);
    }
    return map;
  }, [overview.folder_efficiency]);
  const rows = overview.by_project || [];
  const total = rows.reduce((sum, row) => sum + row.credits, 0);
  return (
    <div className="mtable-scroll uv-scroll">
      <table className="uv-projects">
        <thead><tr><th>프로젝트</th><th className="num">생성</th><th className="num share">공유</th><th className="num">최종 (Yield)</th><th className="num">크레딧</th><th className="num">비중</th></tr></thead>
        <tbody>
          {rows.map((row, index) => {
            const key = row.project_id ?? "__none__", picked = selected === (row.project_id || "__none__");
            const folders = foldersOf.get(key) ?? [];
            const foldable = folders.some((folder) => splitUsageFolderPath(folder.folder_path).episode !== "—");
            const expanded = foldable && (open[key] ?? index === 0);
            const name = shortName(row.project_name, "미분류");
            return (
              <Fragment key={key}>
                <tr className={`${pickClass(picked, selected != null)}${expanded ? " mtable-open" : ""}${index % 2 ? " uv-even" : ""}`} onClick={() => onPick(row)}
                  title={picked ? "다시 누르면 풀립니다" : "누르면 이 프로젝트만 봅니다"}>
                  <td>{foldable ? (
                    <button type="button" className="mtable-fold" aria-expanded={expanded} title="에피소드 / 시퀀스"
                      onClick={(event) => { event.stopPropagation(); setOpen({ ...open, [key]: !expanded }); }}>
                      <svg aria-hidden="true" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.6"><path d="m9 6 6 6-6 6" /></svg>
                      <span className="mtable-name">{name}</span>
                    </button>
                  ) : <span className={`mtable-fold-none ${row.project_id ? "mtable-name" : "mtable-dim"}`}>{name}</span>}</td>
                  <ProjectCells row={row} total={total} models={models.get(row.project_id) || []} name={name} picked={sumPickedModels(folders)} />
                </tr>
                {expanded ? folders.map((folder) => {
                  const levels = splitUsageFolderPath(folder.folder_path);
                  const episode = shortName(folder.episode, levels.episode), scene = shortName(folder.scene, levels.scene);
                  return (
                    <tr key={folder.folder_path} className={`uv-child${selected != null && !picked ? " uv-off" : ""}`}>
                      <td><span className="uv-path">{episode === "—" ? "폴더 미지정" : episode}{scene !== "—" ? <><i>/</i>{scene}</> : null}</span></td>
                      <ProjectCells row={folder} total={total} models={[]} rate={folder.yield_percent ?? folder.final_rate_tenths * 10}
                        name={episode === "—" ? "폴더 미지정" : scene !== "—" ? `${episode} / ${scene}` : episode} picked={folder.models} />
                    </tr>
                  );
                }) : null}
              </Fragment>
            );
          })}
          {!rows.length ? <tr><td colSpan={6} className="mtable-empty">표시할 프로젝트 사용량이 없습니다.</td></tr> : null}
        </tbody>
      </table>
    </div>
  );
}

function MemberUsageTable({ overview, view, selected, onPick }: { overview: TeamOverview; view: MemberFolderView | null; selected: string | null; onPick: (row: TeamWorkerRow) => void }) {
  const models = useMemo(() => groupModelRows(overview.worker_models, (row) => row.creator_uid), [overview.worker_models]);
  const rows = view?.workers ?? overview.by_worker ?? [];
  const max = Math.max(view ? 0 : 1, ...rows.map((row) => row.credits)) || 1; // 옛 서버(view 없음)는 전과 같은 길이
  return (
    <div className="mtable-scroll uv-fill">
      <div className="uv-scroll">
        <table className="mtable-stripe uv-members">
          <thead><tr><th>멤버</th><th className="num">생성</th><th className="num share">공유</th><th className="num">최종</th><th className="num">크레딧</th></tr></thead>
          <tbody>
            {rows.map((row) => {
              // 모델별 수는 폴더로 나뉘어 오지 않는다 — 좁혔을 때 전체 값을 보이면 틀리므로 모델 정보 창을 뺀다
              const key = row.creator_uid || "__none__", detail = view?.narrowed ? [] : models.get(row.creator_uid) || [];
              const name = shortName(row.creator_name, "이름 없는 멤버"), parts = view?.parts.get(row.creator_uid), width = (row.credits / max) * 100;
              const amount = <HoverMetric value={row.credits} rows={detail} metric="credits" />;
              return (
                <tr key={key} className={pickClass(selected === key, selected != null)} onClick={() => onPick(row)}>
                  <td><PickButton on={selected === key}><span className="mtable-name">{name}</span></PickButton></td>
                  <td className="num"><HoverMetric value={row.count} rows={detail} metric="count" /></td>
                  <td className="num share"><CountRate part={row.shared_count} total={row.count} /></td>
                  <td className="num final"><CountRate part={row.final_count} total={row.count} /></td>
                  <td>{view && parts?.length ? (
                    <span className="uv-rate credits"><MemberCreditBar width={width} name={name} folder={view.folder} total={row.credits} parts={parts} /><em>{amount}</em></span>
                  ) : <RateBar percent={width} tone="credits">{amount}</RateBar>}</td>
                </tr>
              );
            })}
            {!rows.length ? <tr><td colSpan={5} className="mtable-empty">이 기간에 만든 사람이 없습니다.</td></tr> : null}
          </tbody>
        </table>
      </div>
    </div>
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
  const [chartPeriodUnit, setChartPeriodUnit] = useState<UsagePeriodUnit>("recent");
  // ★기간을 표·통계·CSV 에도 적용할지(2026-09-23). 기본은 꺼짐 = 종전처럼 표는 전 기간, 차트만 기간별.
  //  켜면 상단 통계·멤버·프로젝트·모델·Yield·내보내기가 **차트와 같은 범위**를 본다.
  const [periodAppliesToAll, setPeriodAppliesToAll] = useState(false);
  const [chartAnchorDate, setChartAnchorDate] = useState(() => new Date());
  const [chartMetric, setChartMetric] = useState<Metric>("credits");
  const [chartModel, setChartModel] = useState("");
  const [modelKept, setModelKept] = useState(false); // 전체 적용에서 기간만 풀었다 — 모델은 화면 전체에 남는다
  // 필터는 같은 권한·공간 안에서 유지한다. 이전 조회의 수치는 보관하지 않는다.
  const [filterModels, setFilterModels] = useState<string[] | null>(null);
  const [selectedWorker, setSelectedWorker] = useState<TeamWorkerRow | null>(null);
  const [selectedProject, setSelectedProject] = useState<TeamProjectRow | null>(null);
  const [selectedGroup, setSelectedGroup] = useState<string | null>(null); // 그룹 id 또는 '그룹 없음' 줄의 id
  const [memberPeriod, setMemberPeriod] = useState<"cycle" | "all">("all"); // 기본은 전체 기간(Jay 2026-12-23) — 옆 그룹별 한도는 이번 충전 기간이라 두 표의 합은 다르다
  const [memberPick, setMemberPick] = useState({ project: "", folder: "" }); // 멤버 표만 좁히는 프로젝트·폴더
  const [loading, setLoading] = useState(true);
  // "" | "hf"(HF 호환 CSV) | "detail"(프로젝트 상세 보고서) — 한 번에 하나만 내려받는다.
  const [exporting, setExporting] = useState<"" | "hf" | "detail">("");
  const [exportError, setExportError] = useState("");
  // 머리 선택기·왼쪽 목록 모두 부모가 확정한 공간을 따른다. 기간과 판 내부 편집은 유지한다.
  const [selectionScope, setSelectionScope] = useState(baseScopeKey);
  if (selectionScope !== baseScopeKey) {
    setSelectionScope(baseScopeKey);
    setSelectedWorker(null); setSelectedProject(null); setSelectedGroup(null); setChartModel(""); setModelKept(false);
    setMemberPick({ project: "", folder: "" });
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
  const appliedModel = periodAppliesToAll || modelKept ? chartModel : "";
  const applyToAll = (on: boolean) => { setPeriodAppliesToAll(on); setModelKept(false); };
  const chooseModel = (model: string) => { setChartModel(model); if (!model) setModelKept(false); };
  const panelFilters = useMemo(() => ({
    workspaceId: workspaceId || undefined,
    groupId: selectedGroup || undefined,
    ...(appliedRange
      ? {
          dateFrom: appliedRange.dateFrom,
          dateTo: appliedRange.dateTo,
          timeFrom: appliedRange.timeFrom,
          timeTo: appliedRange.timeTo,
        }
      : {}),
    ...(appliedModel ? { model: appliedModel } : {}),
  }), [appliedModel, appliedRange, selectedGroup, workspaceId]);
  const selectedProjectFilter = selectedProject
    ? selectedProject.project_id || "__none__"
    : undefined;
  // 표시·페이지네이션 scope 에는 reloadSignal 을 넣지 않는다 — 30초 안전망 갱신마다
  // 페이지가 1로 튕기고 드릴 스냅샷이 무효화되던 문제. 조회(fetch) effect 만 reloadSignal 로 재실행.
  const overviewKey = JSON.stringify([baseScopeKey, panelFilters]);
  const base = useUsageResult<TeamOverview>(overviewKey);
  const overview = base.data;
  useEffect(() => { reserveTableColors((overview?.by_model || []).map((row) => row.model)); }, [overview?.by_model]); // 크레딧 많은 순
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
        const models = [...new Set((nextOverview.by_model || []).map(row => row.model).filter(model => model !== "알 수 없음"))];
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

  // ── 크레딧 풀·그룹(한 번 읽어 카드·그룹 표·그래프가 같이 쓴다) ──
  const credit = useCreditPlan(scope, workspaceId || undefined, reloadSignal, showTable);
  const plan = mine ? null : credit.view;
  const topupDay = plan?.pool?.topup_day ?? 1;
  const cycle = plan?.cycle_start && plan.cycle_end ? { from: plan.cycle_start, to: plan.cycle_end } : null;
  const groupInfo = plan?.groups?.find((group) => group.id === selectedGroup) ?? null;
  const share = selectedWorker ? plan?.members?.find((member) => member.creator_uid === selectedWorker.creator_uid) : undefined;

  // 고른 그룹이 그새 지워졌거나 그룹을 볼 수 없게 됐으면 푼다 — 두면 '그룹 없음' 이름으로 옛 그룹 값이 보인다
  if (selectedGroup && !credit.loading && !groupInfo && selectedGroup !== plan?.unassigned?.group_id) setSelectedGroup(null);
  // 고른 사람이 그새 다른 그룹으로 옮겨졌으면 사람을 푼다 — 두면 이 그룹 범위에 다른 그룹의 한도가 보인다
  const shareGroup = share ? share.group_id ?? plan?.unassigned?.group_id : undefined;
  // 멤버 목록이 한도보다 옛것이라 소속이 어긋난 채 골랐으면 다른 그룹의 한도를 쓰지 않는다(카드도 같은 규칙)
  const personShare = selectedGroup && shareGroup !== selectedGroup ? undefined : share;
  const lastShare = useRef<{ uid?: string | null; group?: string }>({});
  useLayoutEffect(() => {
    const previous = lastShare.current;
    // 소속을 잠시 알 수 없으면(계정이 두 그룹으로 갈림) 앞에 알던 그룹을 남긴다 — 그 뒤에 옮겨진 것도 알아야 한다
    lastShare.current = { uid: selectedWorker?.creator_uid, group: shareGroup ?? (previous.uid === selectedWorker?.creator_uid ? previous.group : undefined) };
    if (selectedGroup && shareGroup && previous.uid === selectedWorker?.creator_uid
      && previous.group !== shareGroup && shareGroup !== selectedGroup) setSelectedWorker(null);
  }, [selectedGroup, selectedWorker, shareGroup]);

  // 멤버 표의 '이번 기간' — 전체 적용이면 그 기간을, 충전 기간을 모르면(전체 공간·구서버) 전체 기간을 쓴다.
  const memberCycle = !periodAppliesToAll && memberPeriod === "cycle" ? cycle : null;
  const memberFilters = memberCycle ? {
    workspaceId: workspaceId || undefined, groupId: selectedGroup || undefined, projectId: selectedProjectFilter,
    dateFrom: memberCycle.from, dateTo: memberCycle.to, model: appliedModel || undefined,
  } : null;
  const memberKey = JSON.stringify([baseScopeKey, memberFilters]);
  const memberResult = useUsageResult<TeamOverview>(memberKey);
  useEffect(() => {
    if (!memberFilters || showTable) return;
    let active = true;
    manageApi.teamOverview(memberFilters)
      .then((response) => {
        if (!active) return;
        if (mismatch(response)) memberResult.fail(scopeError, true);
        else memberResult.success(response);
      })
      .catch(reason => { if (active) memberResult.fail(describeUsageError(reason), denied(reason)); });
    return () => { active = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [memberKey, reloadSignal, showTable]);

  // 그룹·사람을 고르면 위 그래프는 한도 기간마다 0부터 쌓은 사용량 — 첫 칸도 맞도록 그 기간 첫날부터 읽는다.
  const daily = chartRange.bucket === "day";
  const summing = Boolean(plan && daily && (selectedGroup || selectedWorker));
  const limitPeriod = (selectedWorker ? personShare : null)?.limit_period ?? groupInfo?.limit_period ?? "month";
  const trendFrom = summing ? periodStartDay(chartRange.dateFrom, limitPeriod, topupDay) : chartRange.dateFrom;

  // 기간·필터·워크스페이스가 바뀌면 이전 차트가 잘못된 데이터라 비우고 다시 그린다.
  // 반면 reloadSignal(30초 안전망)만 바뀐 재조회는 이전 데이터를 유지한 채 성공 시 교체 —
  // 매 주기 공백→재표시로 깜빡이던 문제 방지. 실패 시에도 이전 데이터 유지.
  const creditPeriod = summing ? limitPeriod : undefined;
  const trendDisplayKey = JSON.stringify([
    baseScopeKey, selectedGroup, chartModel, chartRange.bucket, creditPeriod, trendFrom, chartRange.dateTo,
    chartRange.timeFrom, chartRange.timeTo, selectedCreatorFilter, selectedProjectFilter,
  ]);
  const chart = useUsageResult<{ buckets: TeamBucket[]; credit_basis?: TeamOverview["credit_basis"] }>(trendDisplayKey);
  const trend = chart.data?.buckets;
  const drillError = drillTargetKey && errorText(drill.error);
  const error = [...new Set([errorText(base.error), errorText(workspaceResult.error), exportError,
    drillError, memberFilters ? errorText(memberResult.error) : "", errorText(chart.error)].filter(Boolean))].join(" · ");
  useEffect(() => {
    if (showTable) return;
    let active = true;
    manageApi.teamTimeseries(chartRange.bucket, {
      workspaceId: workspaceId || undefined,
      groupId: selectedGroup || undefined,
      creditPeriod,
      dateFrom: trendFrom,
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
        else chart.success(response);
      })
      .catch(reason => { if (active) chart.fail("사용량 추이를 불러오지 못했습니다.", denied(reason)); });
    return () => { active = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [reloadSignal, trendDisplayKey, showTable]);

  const scopedOverview = overview && drillTargetKey ? drill.data : overview;
  const workerBreakdown = selectedProject ? scopedOverview : overview;
  const projectBreakdown = selectedWorker ? scopedOverview : overview;
  const today = plan?.today ?? todayLocal();
  // 오늘까지의 60일이면 축을 충전 기간 끝까지 늘려 소진 예상·남은 한도를 보인다
  const axisTo = daily && chartPeriodUnit === "recent" && cycle && chartRange.dateTo >= today && cycle.to > chartRange.dateTo ? cycle.to : chartRange.dateTo;
  const trendRows = useMemo(() => fillUsageTrendBuckets(trend ?? [], daily
    ? { ...chartRange, start: new Date(`${trendFrom}T00:00:00`), end: new Date(`${axisTo}T00:00:00`) } : chartRange),
  [axisTo, chartRange, daily, trend, trendFrom]);
  const displayedTrend = daily ? trendRows.filter((row) => row.bucket >= chartRange.dateFrom) : trendRows;
  const chartMessage = trend ? (trend.length ? "" : "선택 기간에 사용 기록이 없습니다.")
    : chart.error ? t("사용량 추이를 불러오지 못했습니다.") : "사용량 계산 중";
  const projection = plan?.history ? projectDepletion(plan.history, 7, plan.today) : null;
  let trendTop: TrendTop | null = null, otherBasis = false;
  if (summing) {
    const sums = trend ? accumulateByPeriod(trendRows, limitPeriod, topupDay) : new Map<string, number>();
    const quota = (selectedWorker ? personShare?.quota : groupInfo?.quota_total) ?? null;
    const used = selectedWorker ? personShare?.used_period
      : groupInfo ? groupInfo.used_period ?? groupInfo.used_month : plan?.unassigned?.used_month;
    const now = sums.get(today);
    // 과거 기간이 섞여도 오늘까지의 같은 기간만 한도와 비교한다.
    const narrowed = Boolean(chartModel || selectedProject);
    const cardBasis = selectedWorker ? personShare?.period_usage?.basis
      : groupInfo ? groupInfo.period_usage?.basis : plan?.unassigned?.month_usage?.basis;
    const graphBasis = chart.data?.credit_basis;
    const different = (cardBasis === "api" && graphBasis === "facts") || (cardBasis === "facts" && graphBasis === "api");
    otherBasis = !narrowed && now != null && used != null && (different || roundCredits(now) !== roundCredits(used));
    const limitStart = periodStartDay(today, limitPeriod, topupDay);
    trendTop = {
      kind: "sum", sums, starts: new Set([...sums.keys()].filter((day) => periodStartDay(day, limitPeriod, topupDay) === day)), limit: narrowed ? null : quota, limitLabel: `${periodUsageLabel(limitPeriod)} 한도`,
      shared: Boolean(selectedWorker && isSharedLimit(plan?.groups?.find((group) => group.id === personShare?.group_id))),
      limitFrom: limitStart > chartRange.dateFrom ? limitStart : chartRange.dateFrom,
      remaining: narrowed || otherBasis || now == null ? null : (selectedWorker ? personShare?.remaining : groupInfo?.remaining) ?? null,
    };
    if (limitStart > axisTo) trendTop.limit = null;
  } else if (daily && plan?.pool) {
    trendTop = { kind: "balance", history: plan.history ?? [], topups: plan.topups ?? [], projection };
  }
  const chargeDays = plan ? displayedTrend.map((row) => row.bucket).filter((day) => daily && periodStartDay(day, "month", topupDay) === day) : [];
  const drillFailed = Boolean(drillError && !scopedOverview);
  const drillPending = Boolean(drillTargetKey && !scopedOverview && !drillFailed);
  const scopedModels = scopedOverview?.by_model || [];
  const modelNames = new Map<string, number>();
  for (const id of filterModels ?? []) {
    const name = modelDisplayName(id);
    modelNames.set(name, (modelNames.get(name) ?? 0) + 1);
  }
  const modelOption = (id: string) => {
    const name = modelDisplayName(id);
    return (modelNames.get(name) ?? 0) > 1 ? `${name} · ${id}` : name;
  };
  const maxModelCredits = Math.max(1, ...scopedModels.map((row) => row.credits));
  const modelCreditTotal = scopedModels.reduce((sum, row) => sum + row.credits, 0);
  const totals = scopedOverview?.totals;
  const selectedWorkspace = workspaces.find((item) => item.id === workspaceId);
  const workspaceLabels = workspaceCommandLabels(workspaces);
  // ★고른 축의 목록은 그대로 두고 **다른 축만 좁힌다**(2026-09-23, Jay 요청).
  //  멤버를 고르면 '프로젝트 사용량'이 그 멤버의 프로젝트별 사용량이 되고, 프로젝트를 고르면
  //  '멤버 사용량'이 그 프로젝트에 쓴 사람만 남는다. 고른 쪽 목록을 좁히면 다른 대상으로 갈아탈 수 없다.
  const memberOverview = memberCycle ? memberResult.data : credit.loading && !mine && !periodAppliesToAll && memberPeriod === "cycle" ? null : workerBreakdown;
  const memberView = useMemo(() => memberOverview ? memberFolderView(memberOverview, memberPick) : null, [memberOverview, memberPick]);
  const workerKey = selectedCreatorFilter ?? null;
  const ranking = (overview?.by_worker || []).filter((row) => row.creator_uid).sort((a, b) => b.credits - a.credits);
  const rank = selectedWorker ? ranking.findIndex((row) => row.creator_uid === workerKey) + 1 : 0;

  const pickWorker = (row: TeamWorkerRow) => {
    setSelectedWorker((row.creator_uid || "__none__") === workerKey ? null : row);
    setSelectedProject(null);
  };
  const pickProject = (row: TeamProjectRow) => {
    setSelectedProject((row.project_id || "__none__") === selectedProjectFilter ? null : row);
    setSelectedWorker(null);
  };
  const pickGroup = (id: string) => {
    if (selectedGroup === id) { setSelectedGroup(null); return; }
    setSelectedGroup(id);
    // 새 그룹에 없는(또는 그룹을 알 수 없는) 사람은 푼다 — 두면 빈 결과가 된다
    if (shareGroup !== id) setSelectedWorker(null);
  };
  const clearAll = () => { clearDrill(); setSelectedGroup(null); applyToAll(false); setChartModel(""); };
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
        downloadCsv(buildHfUsageCsv(response.rows || [], modelDisplayName, !!response.credit_basis), HF_USAGE_REPORT_FILENAME);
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

  if (!showTable && !loading && !workspaces.length && !overview && !drillTargetKey && !selectedGroup && !periodAppliesToAll) {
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

  // 그룹 없음은 인원(지금 있는 사람)에 떠난 사람의 기록이 안 들어 분모로 못 쓴다
  const memberTotal = selectedGroup ? groupInfo?.member_count : selectedWorkspace?.member_count;
  // 그룹 인원은 계정 수, 생성한 멤버는 사람 수 — 한 사람의 계정이 여럿이거나 이어지지 않은 계정이 있으면 계정 수라고 적는다
  const groupByAccount = Boolean(selectedGroup) && plan?.members?.filter((member) => member.group_id === selectedGroup).length !== memberTotal;
  const personName = selectedWorker ? shortName(selectedWorker.creator_name, "이름 없는 멤버") : "";
  const personTag = selectedWorker ? <span className="mtable-chip uv-person">{personName}</span> : null;
  const groupTag = selectedGroup ? <GroupChip group={groupInfo} /> : null;
  const projectTag = selectedProject ? <span className="mtable-chip">{shortName(selectedProject.project_name, "미분류")}</span> : null;
  const periodTag = periodAppliesToAll ? <span className="uv-period-tag"><CalendarIcon />{chartRange.label}</span> : null;
  const modelTag = appliedModel ? <span className="mtable-chip">{modelDisplayName(appliedModel)}</span> : null;
  const tags = <>{personTag ?? groupTag}{projectTag}{modelTag}{periodTag}</>;
  const wholePeriod = periodAppliesToAll ? "" : "전체 기간";
  const personGroupTag = personShare ? <GroupChip group={plan?.groups?.find((group) => group.id === personShare.group_id) ?? null} /> : null;

  // 크레딧 풀 아래 칸(Jay 2026-12-23 시안) — 고른 것이 없으면 거래 원장, 그룹·사람·프로젝트를 고르면 같은 자리에 그 사용 현황.
  // ★원장은 위 요약(생성물 집계)과 **더하면 안 되고**, 프로젝트·사람을 모른다 — 고른 상태에서는 원장 값을 보이지 않는다(2026-09-12).
  const ledger = overview?.ledger;
  let strip: ReactNode = null;
  if (!drillTargetKey && !selectedGroup) {
    // 고르기를 푼 직후 다시 읽는 동안에도 자리를 지킨다. 모델로 좁힌 범위에는 원장이 없다.
    if (ledger || (!overview && !base.error && !appliedModel)) strip = (
      <div className="uv-part">
        <div className="mtable-section-head"><b>{mine ? "내 거래" : "팀 거래"} 사용 현황</b>{periodTag}<span>수집된 거래 기준</span></div>
        {/* 공간을 몰라 합계에 못 넣은 거래는 넷째 칸으로 — 그 공간 것이라는 뜻이 아니라 '위 합계에 안 듦'을 함께 적는다 */}
        <div className={`usage-stat-grid usage-ledger-grid uv-strip${ledger?.unknown_workspace?.count ? " cols-4" : ""}`}>
          <Cell title="크레딧 사용" value={ledger ? credits(ledger.spend) : "—"} />
          <Cell title="크레딧 환불" value={!ledger ? "—" : ledger.refund ? `−${credits(ledger.refund)}` : "0"} />
          <Cell title="크레딧 순사용" value={ledger ? credits(ledger.net) : "—"} />
          {ledger?.unknown_workspace?.count ? (
            <Cell className="warn" title="공간 미확인 거래" value={credits(ledger.unknown_workspace.spend)}
              note={`${n(ledger.unknown_workspace.count)}건 · 환불 ${credits(ledger.unknown_workspace.refund)} · 위 합계에 안 듦`} />
          ) : null}
        </div>
      </div>
    );
  } else {
    const whose = selectedWorker ? personName : selectedProject ? "프로젝트" : "그룹";
    const top = (title: string, name: string | undefined, spent = 0) => {
      const part = creditShare(spent, totals?.credits ?? 0);
      return <Cell title={title} value={name ? <bdi title={name}>{name}</bdi> : "—"} note={name ? `${credits(spent)} 크레딧${part === "—" ? "" : ` · ${whose}의 ${part}`}` : null} />;
    };
    const worker = topRow(scopedOverview?.by_worker, (row) => row.creator_uid);
    const model = topRow(scopedOverview?.by_model, (row) => row.model !== "알 수 없음");
    const project = topRow(scopedOverview?.by_project, (row) => row.project_id);
    // 배수는 평균과 같은 응답의 값으로 센다 — 상세 재조회만 실패하면 옛 상세 값과 새 평균이 섞인다
    const average = ranking.length ? ranking.reduce((sum, row) => sum + row.credits, 0) / ranking.length : 0;
    strip = (
      <div className="uv-part">
        <div className="mtable-section-head">
          <b>{`${whose} 사용 현황`}</b>{selectedWorker ? personGroupTag : groupTag}{projectTag}{modelTag}{periodTag}<span>{wholePeriod}</span>
        </div>
        <div className={`usage-stat-grid usage-ledger-grid uv-strip${!selectedProject ? " cols-4" : mine ? " cols-2" : ""}`}>
          {selectedWorker || mine ? null : top("가장 많이 쓴 멤버", worker && shortName(worker.creator_name, "이름 없는 멤버"), worker?.credits)}
          {top("가장 많이 쓴 모델", model && modelOption(model.model), model?.credits)}
          {selectedProject ? null : top("가장 많이 쓴 프로젝트", project && shortName(project.project_name, "이름 없는 프로젝트"), project?.credits)}
          <Cell title="최종 1개당 크레딧" value={totals?.final_count ? credits((totals.credits - (totals.outside_credits ?? 0)) / totals.final_count) : "—"}
            note={totals ? `최종 선택 ${n(totals.final_count)}개` : null} />
          {selectedWorker ? (
            <Cell title="1인 평균과 비교" value={rank && average > 0 ? `${(ranking[rank - 1].credits / average).toFixed(1)}배` : "—"}
              note={average > 0 ? `${selectedGroup ? groupInfo?.name ?? "그룹 없음" : "워크스페이스"} 1인 평균 ${credits(average)}` : null} />
          ) : null}
        </div>
      </div>
    );
  }
  const crumbs = selectedGroup || drillTargetKey || modelTag || periodAppliesToAll ? (
    <div className="uv-crumbs">
      <b>보는 범위</b>
      {groupTag ? <button type="button" aria-label="그룹 풀기" onClick={() => setSelectedGroup(null)}>{groupTag}<em>그룹</em><i>×</i></button> : null}
      {personTag ? <button type="button" aria-label="멤버 풀기" onClick={() => setSelectedWorker(null)}>{personTag}<em>멤버</em><i>×</i></button> : null}
      {projectTag ? <button type="button" aria-label="프로젝트 풀기" onClick={() => setSelectedProject(null)}>{projectTag}<em>프로젝트</em><i>×</i></button> : null}
      {modelTag ? <button type="button" aria-label="모델 풀기" onClick={() => chooseModel("")}>{modelTag}<em>모델</em><i>×</i></button> : null}
      {periodTag ? <button type="button" aria-label="기간 풀기" onClick={() => { setPeriodAppliesToAll(false); setModelKept(Boolean(chartModel)); }}>{periodTag}<i>×</i></button> : null}
      <button type="button" className="uv-back" onClick={clearAll}>전체 보기로 돌아가기</button>
    </div>
  ) : null;
  const pending = <div className="uv-box uv-wait">사용량 계산 중</div>;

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
            <div className="uv-head-lines"><p>
              {`${mine ? "내 기록" : `멤버 ${n(selectedWorkspace?.member_count ?? totals?.workers ?? 0)}명`} · ${periodAppliesToAll ? chartRange.label : "전체 기간"}`}
              {selectedGroup ? ` · 그룹: ${groupInfo?.name ?? "그룹 없음"}` : ""}
              {selectedWorker ? ` · 인원: ${selectedWorker.creator_name || "이름 없는 멤버"}` : selectedProject ? ` · 프로젝트: ${selectedProject.project_name || "미분류"}` : ""}
            </p>
            {/* 워크스페이스 판은 생성 기록이 아니라 크레딧 조율이라 출처 줄을 숨긴다 */}
            {consoleOpen ? null : (
              <p className="work-source-label">
                {`${basisLabel(scopedOverview?.credit_basis) || t("MV 생성 기록 기준")} · ${mine ? "내 기록만 · 삭제분 포함" : scopedOverview?.credit_basis ? "생성 수는 MV 기록 기준" : "팀 에이전트 자동 보고"}`}
                {totals?.estimated_count && (!scopedOverview?.credit_basis || scopedOverview.credit_basis === "facts") ? (
                  <span title="실제 차감액이 확인되지 않은 생성물 수 — 견적값이 있으면 그 값으로 합산됩니다">
                    {` · 실제 크레딧 미확인 ${n(totals.estimated_count)}건`}
                  </span>
                ) : null}
              </p>
            )}</div>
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
                    {selectedGroup ? ` · 그룹 ${groupInfo?.name ?? "그룹 없음"}` : ""}
                    {selectedWorker ? ` · 인원 ${selectedWorker.creator_name || "이름 없는 멤버"}` : ""}
                    {selectedProject ? ` · 프로젝트 ${selectedProject.project_name || "미분류"}` : ""}
                    {appliedModel ? ` · 모델 ${modelDisplayName(appliedModel)}` : ""}
                    {!periodAppliesToAll ? " (기간을 담으려면 그래프의 '화면 전체'를 누르세요)" : ""}
                  </div>
                  <button type="button" role="menuitem" onClick={() => pickExport("hf")}>
                    <b>Export usage report</b>
                    <span>날짜·멤버·모델별 사용량 합계 · 날짜 없는 기록 제외</span>
                  </button>
                  <button type="button" role="menuitem" onClick={() => pickExport("detail")}>
                    <b>프로젝트 상세 보고서</b>
                    <span>생성물별 원본 크레딧과 힉스필드 대조 결과</span>
                  </button>
                </div>
              </>
            ) : null}
          </div>
        </div>
      </header>

      {showTable ? tableSlot : null}

      {error && <div className="usage-error">{error}</div>}
      {!showTable && loading && !overview && !filterModels ? <div className="usage-loading">사용량 계산 중</div> : null}
      {!showTable && mine && overview && totals && !totals.count && !totals.credits && !overview.by_model.length ? (
        <div className="usage-scope-note">아직 보고된 내 기록이 없습니다. 에이전트가 연결·동기화되면 표시됩니다.</div>
      ) : null}
      {!showTable && !overview && base.error && periodAppliesToAll ? (
        <button type="button" onClick={() => setPeriodAppliesToAll(false)}>{t("기간을 그래프에만 적용")}</button>
      ) : null}
      {!showTable && !filterModels ? crumbs : null}
      {!showTable && filterModels ? (
        <div className="usage-body mtable usage-view">
          <div className="mtable-section-head"><b>요약</b>{tags}<span>{wholePeriod}</span></div>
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
              {selectedWorker && rank
                ? (
                  <div>
                    <span>크레딧 순위</span><strong>{rank}위<small> / {ranking.length}명</small></strong>
                    <em>{`${selectedGroup ? groupInfo?.name ?? "그룹 없음" : "워크스페이스"}의 ${creditShare(ranking[rank - 1].credits, overview?.totals.credits ?? 0)}`}</em>
                  </div>
                ) : mine
                ? <div><span>프로젝트</span><strong>{n(totals.projects)}</strong></div>
                : (
                  // 머리의 '멤버 N명'은 공간 멤버, 여기는 생성 기록이 있는 사람 — 두 수가 달라 보이던 혼동을 한 칸에 함께 적는다
                  <div>
                    <span>생성한 멤버</span>
                    <strong>{n(totals.workers)}{memberTotal ? <small> / {groupByAccount ? `계정 ${n(memberTotal)}개` : `${n(memberTotal)}명`}</small> : null}</strong>
                    <em>1인 평균 {totals.workers ? n(totals.count / totals.workers) : "0"}개</em>
                  </div>
                )}
              <div><span>사용 모델</span><strong>{n(totals.models)}</strong></div>
              <div><span>생성당 평균 크레딧</span><strong>{totals.count ? credits(averageCredits(totals)!) : scopedOverview.credit_basis ? "—" : "0"}</strong></div>
            </div>
          </div> : drillPending || (loading && !overview) ? pending : drillFailed || base.error ? <div className="uv-box uv-wait error">{t("사용량을 불러오지 못했습니다.")}</div> : null}

          {totals?.outside_credits ? <div className="usage-scope-note">생성당 평균에서 MV 생성과 연결되지 않은 {credits(totals.outside_credits)} 크레딧 제외</div> : null}

          {/* 크레딧 풀 — 그룹·사람을 고르면 그 몫. 워크스페이스를 고른 때만. */}
          <CreditPoolSection
            scope={scope}
            view={credit.view}
            error={credit.error}
            groupId={selectedGroup}
            person={selectedWorker ? { uid: selectedWorker.creator_uid, name: personName } : null}
            tags={selectedWorker ? personGroupTag : groupTag}
          />
          {strip}

          {/* 일반 멤버는 본인 한 명뿐이라 그룹·멤버 표를 뺀다 */}
          {!mine ? (
            <div className={`uv-pair uv-people${plan?.groups ? "" : " single"}`}>
              {plan?.groups ? (
                <GroupLimitTable view={plan} selected={selectedGroup} onPick={pickGroup}
                  focusGroup={personShare ? personShare.group_id ?? plan.unassigned?.group_id ?? null : undefined} />
              ) : null}
              <div className="uv-part">
                <div className="mtable-section-head">
                  <b>멤버 사용량</b>
                  {memberView?.projects.length ? (
                    <select className="uv-pick-in" value={memberView.project} onChange={(event) => setMemberPick({ project: event.target.value, folder: "" })} aria-label="멤버 사용량 프로젝트">
                      <option value="">전체 프로젝트</option>
                      {memberView.projects.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
                    </select>
                  ) : null}
                  {memberView?.folders.length ? (
                    <select className="uv-pick-in" value={memberView.folder} onChange={(event) => setMemberPick({ project: memberView.project, folder: event.target.value })} aria-label="멤버 사용량 폴더">
                      <option value="">전체 폴더</option>
                      {memberView.folders.map((item) => <option key={item} value={item}>{item}</option>)}
                    </select>
                  ) : null}
                  {groupTag}{projectTag}{modelTag}{periodTag}
                  {memberOverview?.credit_basis && memberOverview.credit_basis !== scopedOverview?.credit_basis ? <span>{basisLabel(memberOverview.credit_basis)}</span> : null}
                  <span>{memberOverview ? `${(memberView?.workers ?? memberOverview.by_worker).filter(row => row.creator_uid).length}명 · ` : ""}{selectedWorker ? "다시 누르면 풀립니다" : "누르면 그 사람만 봅니다"}</span>
                  {!periodAppliesToAll && cycle ? (
                    <div className="uv-seg small" role="group" aria-label="멤버 사용량 기간">
                      <button type="button" className={memberPeriod === "cycle" ? "on" : ""} aria-pressed={memberPeriod === "cycle"} onClick={() => setMemberPeriod("cycle")}>{`이번 기간 ${dayRange(cycle.from, cycle.to)}`}</button>
                      <button type="button" className={memberPeriod === "all" ? "on" : ""} aria-pressed={memberPeriod === "all"} onClick={() => setMemberPeriod("all")}>전체 기간</button>
                    </div>
                  ) : null}
                </div>
                {memberOverview ? <MemberUsageTable overview={memberOverview} view={memberView} selected={workerKey} onPick={pickWorker} />
                  : (memberCycle ? memberResult.error : base.error || drillFailed) ? <div className="uv-box uv-wait error">사용량을 불러오지 못했습니다.</div> : pending}
              </div>
            </div>
          ) : null}

          <div className="uv-part">
            <div className="mtable-section-head">
              <b>{trendTop?.kind === "sum" ? "누적 사용 · 크레딧 사용량" : trendTop ? "잔액 · 크레딧 사용량" : "기간별 사용량"}</b>
              {personTag ?? groupTag}{projectTag}
              {trendTop?.kind === "balance" && projection ? <span className="credit-warn-pill">{`최근 7일 하루 평균 ${n(projection.perDay)}`}</span> : null}
              {chart.data?.credit_basis && chart.data.credit_basis !== scopedOverview?.credit_basis ? <span>{basisLabel(chart.data.credit_basis)}</span> : null}
              {trendTop?.kind === "sum" ? (
                <span>
                  {limitPeriod === "day" ? "날마다 0부터 다시 쌓입니다" : limitPeriod === "week" ? "월요일마다 0부터 다시 쌓입니다" : "충전일마다 0부터 다시 쌓입니다"}
                  {otherBasis ? chart.data?.credit_basis ? " · 한도 사용량과 집계 기준이 달라 값이 다를 수 있습니다." : " · 이 그래프는 MV 생성 기록 기준이라 위 사용량과 다를 수 있습니다" : ""}
                </span>
              ) : null}
            </div>
            <div className={`uv-box uv-trend${periodAppliesToAll ? " lit" : ""}`}>
              <div className="uv-tools">
                <div>
                  <label>기간</label>
                  <UsagePeriodPicker
                    unit={chartPeriodUnit}
                    anchorDate={chartAnchorDate}
                    onUnitChange={setChartPeriodUnit}
                    onDateChange={setChartAnchorDate}
                  />
                </div>
                <div>
                  <label>모델</label>
                  <select value={chartModel} onChange={(event) => chooseModel(event.target.value)} aria-label="그래프 모델 필터">
                    <option value="">모든 모델</option>
                    {(!chartModel || filterModels.includes(chartModel) ? filterModels : [chartModel, ...filterModels]).map((model) => (
                      <option key={model} value={model}>{modelOption(model)}</option>
                    ))}
                  </select>
                </div>
                <div className="uv-seg" role="group" aria-label="막대 값">
                  <button type="button" className={chartMetric === "credits" ? "on" : ""} aria-pressed={chartMetric === "credits"} onClick={() => setChartMetric("credits")}>크레딧</button>
                  <button type="button" className={chartMetric === "count" ? "on" : ""} aria-pressed={chartMetric === "count"} onClick={() => setChartMetric("count")}>생성 수</button>
                </div>
                <div className="uv-apply">
                  <label>이 기간을</label>
                  <div className="uv-seg" role="group" aria-label="기간을 적용할 곳">
                    <button type="button" className={periodAppliesToAll ? "" : "on"} aria-pressed={!periodAppliesToAll} onClick={() => applyToAll(false)}>그래프</button>
                    <button type="button" className={periodAppliesToAll ? "on" : ""} aria-pressed={periodAppliesToAll} onClick={() => applyToAll(true)}>화면 전체</button>
                  </div>
                  <label>적용</label>
                </div>
              </div>
              <div className="uv-scope">
                {crumbs}
                <span>{!periodAppliesToAll ? "지금은 아래 그래프만 이 기간입니다. 다른 칸은 제목 옆에 적힌 기간입니다."
                  : mine ? "요약 · 모델 · 프로젝트 · 내려받기가 모두 이 기간입니다."
                    : `요약 · 멤버 · 모델 · 프로젝트 · 내려받기가 모두 이 기간입니다.${cycle ? ` 크레딧 풀과 그룹별 한도는 충전 기간(${dayRange(cycle.from, cycle.to)}) 그대로입니다.` : ""}`}</span>
              </div>
              <UsageTrendChart rows={displayedTrend} unit={chartPeriodUnit} metric={chartMetric} top={trendTop}
                title={trendTop?.kind === "balance" ? "워크스페이스 잔액" : selectedWorker ? `${personName} 누적 사용` : "그룹 누적 사용"}
                chargeDays={chargeDays} today={today} message={chartMessage} />
            </div>
          </div>

          {overview ? (
            <div className="uv-pair uv-work">
              <div className="uv-part">
                <div className="mtable-section-head"><b>모델 크레딧</b>{tags}<span>{wholePeriod}</span></div>
                {drillFailed ? <div className="uv-box uv-wait error">{drillError}</div> : drillPending ? pending : (
                  <div className="mtable-scroll uv-scroll usage-model-list">
                    <div className="uv-model-head"><span>모델</span><i /><span>크레딧</span><span>비중</span></div>
                    {scopedModels.map((row, index) => (
                      <HoverDetail
                        key={`${row.model}:${index}`}
                        className="usage-model-row"
                        detail={(
                          <>
                            <strong className="usage-tooltip-title">{modelOption(row.model)}</strong>
                            <span><b>크레딧</b><em>{credits(row.credits)}</em></span>
                            <span><b>전체의</b><em>{creditShare(row.credits, modelCreditTotal)}</em></span>
                            <span><b>생성 수</b><em>{n(row.count)}개</em></span>
                            <span><b>생성당</b><em>{row.count ? credits(averageCredits(row)!) : scopedOverview?.credit_basis ? "—" : "0"} 크레딧</em></span>
                            {row.outside_credits ? <small>MV 생성과 연결되지 않은 {credits(row.outside_credits)} 크레딧 제외</small> : null}
                          </>
                        )}
                      >
                        <span>{modelOption(row.model)}</span><i><b style={{ width: `${(Math.max(0, row.credits) / maxModelCredits) * 100}%` }} /></i>
                        <em>{credits(row.credits)}</em><small>{creditShare(row.credits, modelCreditTotal)}</small>
                      </HoverDetail>
                    ))}
                    {!scopedModels.length ? <div className="usage-inline-state">표시할 모델 사용량이 없습니다.</div> : null}
                  </div>
                )}
              </div>
              <div className="uv-part">
                <div className="mtable-section-head"><b>프로젝트 사용량 · Yield</b>{personTag ?? groupTag}{modelTag}{periodTag}<span>{wholePeriod ? `${wholePeriod} · ` : ""}펼치면 에피소드 / 시퀀스</span></div>
                {projectBreakdown ? <ProjectUsageTable overview={projectBreakdown} selected={selectedProjectFilter ?? null} onPick={pickProject} />
                  : drillFailed ? <div className="uv-box uv-wait error">{drillError}</div> : pending}
              </div>
            </div>
          ) : null}

        </div>
      ) : null}
    </section>
  );
}
