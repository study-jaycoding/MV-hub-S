// 사용량 추이 — 위: 잔액 선(전체) 또는 누적 사용(그룹·사람), 아래: 크레딧 사용량 막대. 두 그래프가 같은 날짜 축을 쓴다(Jay 2026-12-22 시안).
// 막대는 회색(지금 날·시각만 라임)이고, 올린 칸만 모델별 색으로 나뉜다(Jay 2026-12-23).
import { type KeyboardEvent, type MouseEvent, useId, useLayoutEffect, useRef, useState } from "react";
import { balanceTip, type BalancePoint, chartScaleMax, type CreditTopup, dayDiff, type Depletion, shortDay } from "../../lib/creditPlan";
import { balanceRises, type ChartLabel, type LabelBox, placeLabels, sampleLine } from "../../lib/chartLabels";
import { formatCredits, roundCredits } from "../../lib/formatCredits";
import { modelDisplayName } from "../../lib/modelCatalog";
import { type ModelPart, modelParts } from "../../lib/modelColors";
import { averageCredits, formatUsageTrendBucket, type UsagePeriodUnit, type UsageTrendRowLike } from "../../lib/usagePeriod";

export type TrendTop =
  | { kind: "balance"; history: BalancePoint[]; topups: CreditTopup[]; projection: Depletion | null }
  | { kind: "sum"; sums: Map<string, number>; /** 한도 기간의 첫날들 */ starts: Set<string>; limit: number | null; /** 한도·남음이 고른 사람 것이 아니라 그룹 전체 값 */ shared?: boolean; limitLabel: string; limitFrom: string; remaining: number | null };

const n = (value: number) => formatCredits(roundCredits(value || 0));
/** 그래프 위 짧은 숫자 — 100 이상만 반올림한다(작은 크레딧이 0 으로 보이지 않게) */
const brief = (value: number) => n(Math.abs(value) < 100 ? value : Math.round(value));
const WEEKDAYS = "일월화수목금토";
const weekday = (day: string) => WEEKDAYS[new Date(`${day}T00:00:00Z`).getUTCDay()];
const LEFT = 66, RIGHT = 24, TOP = 58, TOP_H = 190, BAR_H = 160, BIG_H = 440;
/** 판 머리(이름·단추) 높이 — .uv-plot-head 높이와 같아야 한다 */
const HEAD = 40;
/** 날짜 줄 높이 · 두 판 사이 · 아래 판 머리에서 막대 자리까지 */
const AXIS = 30, SPLIT = 8, BAR_HEAD = 60;
const GAP = AXIS + SPLIT + BAR_HEAD;
type View = "both" | "top" | "use";

function Ticks({ min, max, y, x2, big }: { min: number; max: number; y: (value: number) => number; x2: number; big: boolean }) {
  const parts = big && Number.isInteger((max - min) / 8) ? 8 : 4;
  return <>{Array.from({ length: parts + 1 }, (_, index) => min + (max - min) * index / parts).map(value => (
    <g key={value}>
      <line className="grid" x1={LEFT} x2={x2} y1={y(value)} y2={y(value)} />
      <text className="axis" x={LEFT - 10} y={y(value) + 4} textAnchor="end">{n(value)}</text>
    </g>
  ))}</>;
}

function Pill({ x, y, width, className, children }: { x: number; y: number; width: number; className: string; children: string }) {
  return <g className={className}><rect x={x} y={y} width={width} height={20} rx={10} /><text x={x + width / 2} y={y + 14} textAnchor="middle">{children}</text></g>;
}

/** 끝만 둥근 막대 — 0 선(from)에서 값(to)까지 */
function barPath(x: number, width: number, from: number, to: number) {
  const r = Math.min(8, width / 2, Math.abs(from - to)) * (to < from ? 1 : -1), side = Math.abs(r);
  return `M${x},${from} V${to + r} Q${x},${to} ${x + side},${to} H${x + width - side} Q${x + width},${to} ${x + width},${to + r} V${from} Z`;
}

export function UsageTrendChart({ rows, unit, metric, top, title = "", chargeDays, today, message }: {
  /** 빈 칸 없이 이어진 버킷(시각 단위면 시각, 아니면 날짜) */
  rows: UsageTrendRowLike[];
  unit: UsagePeriodUnit;
  metric: "credits" | "count";
  top: TrendTop | null;
  /** 위 그래프 이름 */
  title?: string;
  chargeDays: string[];
  today: string;
  /** 막대가 없을 때의 안내(계산 중·실패·기록 없음) */
  message: string;
}) {
  const wrap = useRef<HTMLDivElement>(null);
  const tipId = useId();
  const paint = `uv${tipId.replace(/\W/g, "")}`; // url(#…) 에 쓸 수 있는 글자만
  const [width, setWidth] = useState(1000);
  const [hovered, setHover] = useState<number | null>(null);
  const hover = hovered != null && hovered < rows.length ? hovered : null; // 올린 채 기간이 줄면 그 칸이 없다
  // 하나만 골라 크게 보기(Jay 2026-12-23 시안) — 위 그래프가 없는 화면은 막대뿐이라 고를 것이 없다
  const [picked, setPicked] = useState<View>("both");
  const view: View = top ? picked : "use";
  const big = Boolean(top) && view !== "both";
  const showTop = view !== "use", showBars = view !== "top";
  const topHeight = big ? BIG_H : TOP_H;
  const choose = (next: View) => { setPicked(next); setHover(null); };
  useLayoutEffect(() => {
    const element = wrap.current;
    if (!element) return;
    const measure = () => { if (element.clientWidth) setWidth(element.clientWidth); };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  const daily = rows.length > 0 && !rows[0].bucket.includes("T");
  const indexOf = new Map(rows.map((row, index) => [row.bucket, index]));
  const right = width - RIGHT;
  const column = (right - LEFT) / Math.max(1, rows.length);
  const x = (index: number) => LEFT + (index + 0.5) * column;
  const todayIndex = daily ? indexOf.get(today) ?? -1 : -1;
  // 라임으로 칠할 칸 — 날짜면 오늘, 시각이면 지금 분 또는 지금 시
  const clock = new Date(), two = (value: number) => String(value).padStart(2, "0");
  const nowKey = `${today}T${two(clock.getHours())}:`;
  const nowIndex = daily ? todayIndex : indexOf.get(nowKey + two(clock.getMinutes())) ?? indexOf.get(`${nowKey}00`) ?? -1;
  const isFuture = (index: number) => daily && rows[index].bucket > today;

  // ── 위 그래프 ──
  const points = !top ? [] : top.kind === "balance"
    ? top.history.filter((point) => indexOf.has(point.day)).map((point) => ({ day: point.day, value: point.credits }))
    : rows.filter((row, index) => !isFuture(index) && top.sums.has(row.bucket)).map((row) => ({ day: row.bucket, value: top.sums.get(row.bucket)! }));
  const limit = top?.kind === "sum" ? top.limit : null;
  const topMin = -chartScaleMax(Math.max(0, ...points.map(point => -point.value)));
  const topMax = chartScaleMax(Math.max(0, limit ?? 0, ...points.map((point) => point.value))) || (topMin ? 0 : 1000);
  const yTop = (value: number) => TOP + (topMax - Math.max(topMin, value)) / (topMax - topMin) * topHeight;
  const px = (day: string) => x(indexOf.get(day)!);
  // 누적은 한도 기간마다 0부터라 기간 첫날에 선을 끊는다. 잔액은 하루 넘게 확인이 없던 곳만 점선으로 잇는다.
  const segments: { day: string; value: number }[][] = [];
  points.forEach((point, index) => {
    if (!index || (top?.kind === "sum" && top.starts.has(point.day))) segments.push([]);
    segments[segments.length - 1].push(point);
  });
  const gaps = top?.kind === "balance"
    ? points.slice(1).map((to, index) => ({ from: points[index], to })).filter(({ from, to }) => dayDiff(from.day, to.day) > 1) : [];
  const last = points[points.length - 1];
  const projection = top?.kind === "balance" && last && last.day === top.history[top.history.length - 1].day ? top.projection : null;
  const axisEnd = rows[rows.length - 1]?.bucket ?? "";
  const projectionEnd = projection && daily && last && axisEnd > last.day ? (projection.depleteDay < axisEnd ? projection.depleteDay : axisEnd) : null;
  let previousX = -Infinity, previousRow = 1;
  const topups = top?.kind !== "balance" ? [] : [...new Set(top.topups.map((topup) => topup.day))].filter((day) => indexOf.has(day)).sort().map((day) => {
    const at = px(day), row = at - previousX < 76 ? 1 - previousRow : 0;
    previousX = at; previousRow = row;
    return { day, at, row, credits: top.topups.filter((topup) => topup.day === day).reduce((sum, topup) => sum + topup.credits, 0) };
  });

  // ── 아래 막대 ──
  const barTop = !top ? BAR_HEAD : showTop ? TOP + topHeight + GAP : TOP;
  const barHeight = !top ? 180 : big ? BIG_H : BAR_H;
  const base = showBars ? barTop + barHeight : TOP + topHeight;
  const plotTop = top ? TOP : barTop;
  const height = base + AXIS;
  const barPanel = big ? -HEAD : barTop - BAR_HEAD;
  const barMin = -chartScaleMax(Math.max(0, ...rows.map(row => -row[metric])));
  const barMax = chartScaleMax(Math.max(0, ...rows.map((row) => row[metric] || 0)), metric === "count") || (barMin ? 0 : 4);
  const yBar = (value: number) => base - (value - barMin) / (barMax - barMin) * barHeight;
  const zero = yBar(0);
  const barWidth = Math.min(column * 0.78, 38);
  const slotWidth = Math.min(column * 0.92, 48);
  const what = metric === "credits" ? "크레딧 사용량" : `${daily ? "날마다 " : ""}만든 수`;
  const labelStep = Math.max(unit === "recent" ? 7 : 1, Math.ceil(44 / column));
  const label = (index: number) => {
    const { bucket } = rows[index];
    if (index === todayIndex) return "오늘";
    if (!daily) return formatUsageTrendBucket(bucket);
    return unit === "week" ? `${shortDay(bucket)} ${weekday(bucket)}` : shortDay(bucket);
  };
  const showLabel = (index: number) => index === todayIndex
    || (index % labelStep === 0 && (todayIndex < 0 || Math.abs(index - todayIndex) * column >= 44));

  const row = hover == null ? null : rows[hover];
  const tip = row && top?.kind === "balance" ? balanceTip(top.history, top.topups, row.bucket) : null;
  const sum = row && top?.kind === "sum" && !isFuture(hover!) ? top.sums.get(row.bucket) : undefined;
  const hoverValue = tip ? tip.balance : sum;
  const future = hover != null && isFuture(hover);
  const parts = row && !message && !future ? modelParts((row.models ?? []).map((item) => ({ model: item.model, value: item[metric] || 0 }))) : [];
  // 환불로 음수인 몫이 섞이면 막대를 나눌 수 없다 — 카드에만 적는다
  const partName = (part: ModelPart) => part.more ? `그 밖 ${part.more}개 모델` : modelDisplayName(part.model);
  const stack = parts.every((part) => part.value > 0) ? parts : [];
  // 카드의 큰 숫자 — 잔액·누적만 크게 본 화면과 막대 자료가 아직 없을 때는 위 그래프 값
  const topFirst = view === "top" || Boolean(message);
  const topWord = tip ? "잔액" : "누적 사용";
  const topValue = tip ? `${tip.observed ? "" : "≈ "}${n(tip.observed ? tip.balance : Math.round(tip.balance))}` : sum != null ? n(sum) : null;
  const usedText = (key: "credits" | "count") => (key === "credits" ? n(row?.credits ?? 0) : `${(row?.count || 0).toLocaleString()}개`);
  const other = metric === "credits" ? "count" as const : "credits" as const;
  const useWord = { credits: "쓴 크레딧", count: "생성 수" };
  const pick = (index: number) => setHover(Math.max(0, Math.min(rows.length - 1, index)));
  const onMove = (event: MouseEvent<SVGRectElement>) => {
    const box = event.currentTarget.getBoundingClientRect();
    if (box.width) pick(Math.floor(((event.clientX - box.left) / box.width) * rows.length));
  };
  const onKeyDown = (event: KeyboardEvent) => {
    const move = event.key === "ArrowLeft" ? -1 : event.key === "ArrowRight" ? 1 : 0;
    if (!move) return;
    event.preventDefault();
    pick((hover ?? 0) + move);
  };
  const tipLeft = hover == null ? 0 : (x(hover) / width) * 100;
  const nowText = last ? `${last.day === today ? "오늘" : shortDay(last.day)} ${top?.kind === "sum" ? "누적 " : ""}${n(last.value)}` : "";
  const nowWidth = Math.max(96, nowText.length * 9 + 14);
  // 알약은 마지막 점 왼쪽 위 — 그 폭 안을 지나는 선(내려오는 잔액)보다 위에 둔다
  const lineTop = last ? Math.min(...(segments[segments.length - 1] ?? []).filter((point) => px(point.day) >= px(last.day) - nowWidth - 10 - column).map((point) => yTop(point.value))) : 0;
  const nearLimit = last && limit != null && Math.abs(yTop(last.value) - yTop(limit)) < 48;

  const nowBox = last ? {
    x: Math.max(LEFT, Math.min(right - nowWidth, nearLimit ? px(last.day) + 12 : px(last.day) - nowWidth - 10)),
    y: nearLimit ? Math.min(yTop(last.value) + 6, yTop(0) - 24) : Math.max(TOP - 22, Math.min(yTop(last.value) - 38, lineTop - 30)),
  } : null;
  const endY = projection && projectionEnd && last ? yTop(last.value - projection.perDay * dayDiff(last.day, projectionEnd)) : null;
  const warnBox = endY == null ? null : { x: Math.min(px(projectionEnd!) - 63, right - 126), y: Math.min(endY + 10, yTop(0) - 24) };

  // ── 그래프 위 숫자 ──
  const labelSize = big ? 13 : 12;
  const rises = top?.kind === "balance" ? balanceRises(points, (topMax - topMin) * 0.05) : [];
  const high = points.reduce<(typeof points)[number] | undefined>((best, point) => (!best || point.value > best.value ? point : best), undefined);
  const low = points.reduce<(typeof points)[number] | undefined>((best, point) => (!best || point.value < best.value ? point : best), undefined);
  const pointLabel = (point: (typeof points)[number], below = false): ChartLabel & { point?: typeof point } => {
    const at = px(point.day), y = yTop(point.value), up = y - 10, down = y + 10 + labelSize * 0.8;
    const spots = [up, down].flatMap((side) => [{ x: at, y: side, anchor: "middle" as const }, { x: at + 3, y: side, anchor: "start" as const }, { x: at - 3, y: side, anchor: "end" as const }]);
    return { key: point.day, text: brief(point.value), spots: below ? [...spots.slice(3), ...spots.slice(0, 3)] : spots, point };
  };
  const chargeLines = daily ? chargeDays.filter((day) => indexOf.has(day)).map((day) => {
    const at = px(day) - column / 2;
    return { day, x1: at, x2: at, y1: top ? 20 : barTop - 8, y2: base };
  }) : [];
  const topLabels = !showTop ? [] : (() => {
    const lows = new Set(rises.map((rise) => rise.from));
    if (top?.kind === "balance" && low) lows.add(low);
    const main = [...lows, ...rises.map((rise) => rise.to), ...(high ? [high] : [])];
    const stride = Math.max(1, Math.ceil(80 / column));
    const wanted = [...new Set([...main, ...(big ? points.filter((_, index) => index % stride === 0) : [])])].filter((point) => point !== last);
    const boxes: LabelBox[] = [...chargeLines, ...topups.map((item) => ({ x1: item.at - 36, x2: item.at + 36, y1: 19 + item.row * 18, y2: 36 + item.row * 18 }))];
    if (nowBox) boxes.push({ x1: nowBox.x, x2: nowBox.x + nowWidth, y1: nowBox.y, y2: nowBox.y + 20 });
    if (warnBox) boxes.push({ x1: warnBox.x, x2: warnBox.x + 126, y1: warnBox.y, y2: warnBox.y + 20 });
    const line = segments.flatMap((segment) => sampleLine(segment.map((point) => ({ x: px(point.day), y: yTop(point.value) }))));
    if (last && endY != null) line.push(...sampleLine([{ x: px(last.day), y: yTop(last.value) }, { x: px(projectionEnd!), y: endY }]));
    for (const item of topups) line.push(...sampleLine([{ x: item.at, y: 36 + item.row * 18 }, { x: item.at, y: yTop(0) }]));
    if (top?.kind === "sum" && limit != null && indexOf.has(top.limitFrom)) {
      const at = yTop(limit);
      boxes.push({ x1: right - 220, x2: right, y1: at - 20, y2: at });
      line.push(...sampleLine([{ x: px(top.limitFrom) - column / 2, y: at }, { x: right, y: at }]));
      if (last && top.remaining) boxes.push({ x1: px(last.day) - 140, x2: px(last.day) + 140, y1: (yTop(last.value) + at) / 2 - 8, y2: (yTop(last.value) + at) / 2 + 8 });
    }
    return placeLabels<ChartLabel & { point?: (typeof points)[number] }>([
      ...wanted.slice(0, main.length).map((point) => pointLabel(point, lows.has(point))),
      ...rises.map((rise) => {
        const middle = (px(rise.from.day) + px(rise.to.day)) / 2, y = (yTop(rise.from.value) + yTop(rise.to.value)) / 2;
        return { key: `rise-${rise.to.day}`, text: `+${brief(rise.amount)}`, spots: [{ x: middle - 13, y, anchor: "end" as const }, { x: middle + 13, y, anchor: "start" as const }] };
      }),
      ...wanted.slice(main.length).map((point) => pointLabel(point)),
    ], { bounds: { x1: LEFT, y1: 16, x2: right, y2: yTop(topMin) + 2 }, boxes, line, size: labelSize });
  })();
  const barBoxes = !showBars ? [] : rows.flatMap((item, index) => {
    const value = item[metric] || 0;
    return value ? [{ item, value, index, box: { x1: x(index) - barWidth / 2, x2: x(index) + barWidth / 2, y1: value < 0 ? zero : Math.min(yBar(value), zero - 3), y2: Math.max(zero, yBar(value)) } }] : [];
  });
  const hoverBar = barBoxes.find((item) => item.index === hover && item.value > 0)?.box;
  const stackTotal = stack.reduce((amount, part) => amount + part.value, 0);
  const barLabels = placeLabels(
    [...barBoxes].sort((a, b) => Math.abs(b.value) - Math.abs(a.value)).map(({ item, value, index, box }) => ({
      key: item.bucket, own: box, text: column >= 60 ? n(value) : brief(value),
      spots: [0, -5, 5].map((shift) => ({ x: x(index) + shift, y: box.y1 - 5, anchor: "middle" as const })),
    })),
    { bounds: { x1: LEFT - 6, y1: barTop - 16, x2: width, y2: base }, size: labelSize,
      boxes: [...barBoxes.map(({ box }) => box), ...chargeLines] },
  );

  // ── 오른쪽 위 요약 ──
  const bucketName = (bucket: string) => (daily ? shortDay(bucket) : formatUsageTrendBucket(bucket));
  const used = barBoxes.length ? barBoxes : rows.flatMap((item) => (item[metric] ? [{ item, value: item[metric] }] : []));
  const total = used.reduce((amount, { value }) => amount + value, 0);
  const most = used.reduce<(typeof used)[number] | null>((best, entry) => (!best || entry.value > best.value ? entry : best), null);
  const made = metric === "credits" ? "쓴" : "만든";
  const summary: { name: string; value: string; hint?: string }[] = view === "use"
    ? most ? [
      { name: "합계", value: n(total) }, { name: `가장 많이 ${made} ${daily ? "날" : "때"}`, value: `${bucketName(most.item.bucket)} · ${n(most.value)}` },
      ...(daily ? [{ name: `${made} 날`, value: `${used.length}일` }, { name: `${made} 날 평균`, value: n(total / used.length) }] : []), // 시각 단위는 칸이 분일 수도 있어 세지 않는다
    ] : []
    : last && high && low ? top?.kind === "balance" ? [
      { name: last.day === today ? "지금 잔액" : `${shortDay(last.day)} 잔액`, value: n(last.value) },
      { name: "가장 많을 때", value: `${shortDay(high.day)} · ${n(high.value)}` }, { name: "가장 적을 때", value: `${shortDay(low.day)} · ${n(low.value)}` },
      ...(rises.length ? [{ name: "들어온 크레딧", value: `${rises.length}번 · +${n(rises.reduce((amount, rise) => amount + rise.amount, 0))}`, hint: "그래프에 파란 글자로 적은 큰 증가만 셉니다. 작은 증가는 빠집니다." }] : []),
    ] : [
      { name: last.day === today ? "지금 누적" : `${shortDay(last.day)} 누적`, value: n(last.value) },
      { name: "가장 많을 때", value: `${shortDay(high.day)} · ${n(high.value)}` },
    ] : [];
  const topName = top?.kind === "sum" ? "누적 사용" : "잔액";
  const bigButton = (next: View, name: string) => (
    <button type="button" className="uv-big" aria-label={big ? undefined : `${name} 크게 보기`} onClick={() => choose(big ? "both" : next)}>{big ? "함께 보기" : "크게 보기"}</button>
  );

  return (
    <>
    {top || summary.length ? (
      <div className="uv-trend-view">
        {top ? (
          <div className="uv-seg" role="group" aria-label="볼 그래프">
            {([["both", "함께"], ["top", topName], ["use", what]] as const).map(([key, name]) => (
              <button key={key} type="button" className={view === key ? "on" : ""} aria-pressed={view === key} onClick={() => choose(key)}>{name}</button>
            ))}
          </div>
        ) : null}
        <div className="uv-trend-sum">{summary.map(({ name, value, hint }) => <span key={name} title={hint}>{name}<b>{value}</b></span>)}</div>
      </div>
    ) : null}
    {top ? <div className="uv-plot-head"><span>{showTop ? title : what}</span>{bigButton("top", title)}</div> : null}
    <div className="credit-chart-wrap uv-chart" ref={wrap}>
      <svg className="credit-chart" width={width} height={height} viewBox={`0 0 ${width} ${height}`} role="img"
        aria-label={view === "use" ? what : `${top?.kind === "balance" ? "워크스페이스 잔액" : "누적 사용"}${showBars ? `과 ${what}` : ""}`}>
        <defs>
          <linearGradient id={`${paint}-bar`} x1="0" y1="0" x2="0" y2="1"><stop offset="0" stopColor="#6a6d78" /><stop offset="1" stopColor="#6a6d78" stopOpacity={0.04} /></linearGradient>
          <linearGradient id={`${paint}-now`} x1="0" y1="0" x2="0" y2="1"><stop offset="0" stopColor="var(--accent)" /><stop offset="1" stopColor="var(--accent)" stopOpacity={0.04} /></linearGradient>
          <linearGradient id={`${paint}-area`} x1="0" y1="0" x2="0" y2="1"><stop offset="0" stopColor="var(--accent)" stopOpacity={0.26} /><stop offset="1" stopColor="var(--accent)" stopOpacity={0.02} /></linearGradient>
        </defs>
        {showTop ? <rect className="uv-panel" x={8} width={Math.max(1, width - 16)} y={-HEAD} height={HEAD + TOP + topHeight + AXIS} rx={16} /> : null}
        {showBars ? <rect className="uv-panel" x={8} width={Math.max(1, width - 16)} y={barPanel} height={height - barPanel} rx={16} /> : null}
        {hover != null && showTop ? <rect className="uv-slot" x={x(hover) - slotWidth / 2} width={slotWidth} y={TOP} height={topHeight} rx={4} /> : null}
        {hover != null && showBars ? <rect className="uv-slot" x={x(hover) - slotWidth / 2} width={slotWidth} y={barTop} height={barHeight} rx={4} /> : null}
        {showTop ? <Ticks min={topMin} max={topMax} y={yTop} x2={right} big={big} /> : null}
        {chargeLines.map(({ day, ...line }) => (
          <g key={day}>
            <line className="month-line" {...line} />
            {top ? <text className="axis" x={px(day) - column / 2 + (px(day) > right - 80 ? -6 : 6)} y={13} textAnchor={px(day) > right - 80 ? "end" : "start"}>{`${shortDay(day)} 충전일`}</text> : null}
          </g>
        ))}
        {showTop ? <>
        {segments.map((segment) => {
          const line = segment.map((point) => `${px(point.day).toFixed(1)},${yTop(point.value).toFixed(1)}`);
          return (
            <g key={segment[0].day}>
              <path className="area" style={{ fill: `url(#${paint}-area)` }} d={`M${px(segment[0].day).toFixed(1)},${yTop(0)} L${line.join(" L")} L${px(segment[segment.length - 1].day).toFixed(1)},${yTop(0)} Z`} />
              <polyline className="line" points={line.join(" ")} />
              {segment.length === 1 && segment[0] !== last ? <circle className="dot" cx={px(segment[0].day)} cy={yTop(segment[0].value)} r={3} /> : null}
            </g>
          );
        })}
        {gaps.map(({ from, to }) => <line key={from.day} className="gapline" x1={px(from.day)} y1={yTop(from.value)} x2={px(to.day)} y2={yTop(to.value)} />)}
        {topups.map((item) => (
          <g key={item.day} className="topup-mark">
            <line x1={item.at} x2={item.at} y1={36 + item.row * 18} y2={yTop(0)} />
            <rect x={item.at - 36} y={19 + item.row * 18} width={72} height={17} rx={8.5} />
            <text x={item.at} y={31.5 + item.row * 18} textAnchor="middle">{`+${n(item.credits)}`}</text>
          </g>
        ))}
        {top?.kind === "sum" && limit != null && indexOf.has(top.limitFrom) ? (
          <>
            <line className="uv-limit" x1={px(top.limitFrom) - column / 2} x2={right} y1={yTop(limit)} y2={yTop(limit)} />
            <text className="uv-limit-text" x={right} y={yTop(limit) - 7} textAnchor="end">{`${top.shared ? "그룹 전체 " : ""}${top.limitLabel} ${n(limit)}`}</text>
            {last && top.remaining != null && top.remaining > 0 && yTop(last.value) - yTop(limit) > 24 ? (
              <>
                <line className="uv-left" x1={px(last.day)} x2={px(last.day)} y1={yTop(last.value) - 7} y2={yTop(limit) + 3} />
                <text className="uv-left-text" x={px(last.day) + (px(last.day) > right - 120 ? -9 : 9)} y={(yTop(last.value) + yTop(limit)) / 2 + 4}
                  textAnchor={px(last.day) > right - 120 ? "end" : "start"}>{`${top.shared ? "그룹 전체 " : ""}남음 ${n(top.remaining)}`}</text>
              </>
            ) : null}
          </>
        ) : null}
        {projection && projectionEnd && last && endY != null && warnBox ? (
          <>
            <line className="projection" x1={px(last.day)} y1={yTop(last.value)} x2={px(projectionEnd)} y2={endY} />
            <Pill className="pill warn" {...warnBox} width={126}>{`이 속도면 ${shortDay(projection.depleteDay)} 소진`}</Pill>
          </>
        ) : null}
        {topLabels.map(({ key, text, spot, point }) => (
          <g key={key}>
            {point ? <circle className="uv-mark" cx={px(point.day)} cy={yTop(point.value)} r={3.5} /> : null}
            <text className={point ? "uv-value" : "uv-value rise"} style={{ fontSize: labelSize }} x={spot.x} y={spot.y} textAnchor={spot.anchor}>{text}</text>
          </g>
        ))}
        {last && nowBox ? (
          <>
            <circle className="dot now" cx={px(last.day)} cy={yTop(last.value)} r={5} />
            <Pill className="pill now" width={nowWidth} {...nowBox}>{nowText}</Pill>
          </>
        ) : null}
        {top && !last ? <text className="axis" x={(LEFT + right) / 2} y={TOP + topHeight / 2} textAnchor="middle">{top.kind === "balance" ? "이 기간에는 잔액 확인이 없습니다" : message}</text> : null}
        </> : null}

        {showBars ? <>
        {big ? null : <text className="uv-plot-title" x={24} y={barPanel + 25}>{what}</text>}
        <Ticks min={barMin} max={barMax} y={yBar} x2={right} big={big} />
        {barMin < 0 && <line className="grid" x1={LEFT} x2={right} y1={zero} y2={zero} />}
        </> : null}
        {rows.map((item, index) => {
          const value = item[metric] || 0;
          return (
            <g key={item.bucket} data-bucket={item.bucket}>
              {showBars && value ? <path className={`uv-bar${index === nowIndex ? " now" : ""}`} style={value < 0 || (index === hover && stack.length) ? undefined : { fill: `url(#${paint}-${index === nowIndex ? "now" : "bar"})` }}
                d={barPath(x(index) - barWidth / 2, barWidth, zero, value < 0 ? Math.max(yBar(value), zero + 3) : Math.min(yBar(value), zero - 3))} /> : null}
              {showLabel(index) ? [...(showTop ? [TOP + topHeight] : []), ...(showBars ? [base] : [])].map((line) => (
                <text key={line} className={`axis${index === todayIndex ? " uv-today" : isFuture(index) ? " uv-future" : ""}`} x={x(index)} y={line + 19} textAnchor="middle">{label(index)}</text>
              )) : null}
            </g>
          );
        })}
        {hoverBar && stack.length ? (
          <>
            <clipPath id={`${paint}-clip`}><path d={barPath(x(hover!) - barWidth / 2, barWidth, zero, hoverBar.y1)} /></clipPath>
            <g clipPath={`url(#${paint}-clip)`}>
              {stack.map((part, index) => {
                const from = stack.slice(0, index).reduce((amount, item) => amount + item.value, 0) / stackTotal, size = zero - hoverBar.y1;
                return <rect key={part.model} className="uv-part-bar" x={x(hover!) - barWidth / 2} width={barWidth} y={zero - (from + part.value / stackTotal) * size} height={part.value / stackTotal * size} style={{ fill: part.color }} />;
              })}
            </g>
          </>
        ) : null}
        {barLabels.map(({ key, text, spot }) => <text key={key} className="uv-value" style={{ fontSize: labelSize }} x={spot.x} y={spot.y} textAnchor="middle">{text}</text>)}
        {showBars && message ? <text className="axis" x={(LEFT + right) / 2} y={barTop + barHeight / 2} textAnchor="middle">{message}</text> : null}
        {hover != null && showTop && hoverValue != null ? <g className="hover"><circle cx={x(hover)} cy={yTop(hoverValue)} r={5} /></g> : null}
        <rect className={top && !big ? "hit zoom" : "hit"} x={LEFT} y={plotTop} width={Math.max(1, right - LEFT)} height={base - plotTop}
          onClick={(event) => { if (top && !big) choose(event.clientY - event.currentTarget.getBoundingClientRect().top < topHeight + AXIS + SPLIT / 2 ? "top" : "use"); }}
          tabIndex={0} role="button" aria-label="좌우 화살표로 날짜별 값 보기" aria-describedby={hover != null ? tipId : undefined}
          onMouseMove={onMove} onMouseLeave={() => setHover(null)} onFocus={() => pick(todayIndex < 0 ? 0 : todayIndex)} onBlur={() => setHover(null)} onKeyDown={onKeyDown} />
      </svg>
      {top && !big ? <div className="uv-big-at" style={{ top: barPanel + 6 }}>{bigButton("use", what)}</div> : null}
      {row && (tip || !message) ? (
        <div id={tipId} className={`usage-tooltip credit-chart-tip uv-tip${tipLeft > 60 ? " left" : ""}`} role="tooltip"
          style={{ left: `${tipLeft}%`, ...(top && !big ? { top: "auto", bottom: AXIS + 8 } : null) }}>
          {future ? null : <strong className="uv-tip-value">{topFirst ? topValue ?? "—" : usedText(metric)}</strong>}
          <div className="uv-tip-date">
            <b>{daily ? `${Number(row.bucket.slice(5, 7))}월 ${Number(row.bucket.slice(8, 10))}일 (${weekday(row.bucket)})${row.bucket === today ? " · 오늘" : ""}` : formatUsageTrendBucket(row.bucket)}</b>
            {future ? null : ` ${topFirst ? topWord : useWord[metric]}`}
          </div>
          {topFirst || !parts.length ? null : (
            <div className="uv-tip-models">
              {parts.map((part) => <p key={part.model}><i style={{ background: part.color }} /><b>{partName(part)}</b><em>{metric === "credits" ? n(part.value) : `${part.value.toLocaleString()}개`}</em></p>)}
            </div>
          )}
          {!topFirst && topValue != null ? <span><b>{topWord}</b><em>{topValue}</em></span> : null}
          {tip?.change != null && tip.prevDay ? (
            <span>
              <b>{dayDiff(tip.prevDay, row.bucket) === 1 ? "전날보다" : `${shortDay(tip.prevDay)} 확인보다`}</b>
              <em className={tip.change > 0 ? "up" : tip.change < 0 ? "down" : ""}>{`${tip.change > 0 ? "+" : tip.change < 0 ? "−" : ""}${n(Math.abs(tip.change))}`}</em>
            </span>
          ) : null}
          {tip?.topups.length ? <span><b>{`추가 크레딧 · ${tip.topups.length}회`}</b><em className="up">{`+${n(tip.topups.reduce((total, topup) => total + topup.credits, 0))}`}</em></span> : null}
          {tip?.topups.filter((topup) => topup.note).map((topup) => <small key={topup.id}>{`${shortDay(topup.day)} 메모 · ${topup.note}`}</small>)}
          {future ? <small>아직 오지 않은 날입니다</small> : message ? null : (
            <>
              {topFirst ? <span><b>{useWord[metric]}</b><em>{usedText(metric)}</em></span> : null}
              <span><b>{useWord[other]}</b><em>{usedText(other)}</em></span>
            </>
          )}
          {row.count || row.outside_credits != null ? <span><b>생성당 크레딧</b><em>{row.count ? n(averageCredits(row)!) : "—"}</em></span> : null}
          {row.outside_credits ? <small>MV 생성과 연결되지 않은 {n(row.outside_credits)} 크레딧 제외</small> : null}
          {tip && !tip.observed ? <small>이날은 잔액 확인이 없어 앞뒤 확인을 이은 선입니다</small> : null}
        </div>
      ) : null}
    </div>
    </>
  );
}
