export type UsagePeriodUnit = "hour" | "day" | "week" | "month" | "recent"; // recent = 고른 날까지 60일
export type UsageTrendBucket = "minute" | "hour" | "day";

export interface UsagePeriodRange {
  unit: UsagePeriodUnit;
  bucket: UsageTrendBucket;
  start: Date;
  end: Date;
  dateFrom: string;
  dateTo: string;
  timeFrom?: string;
  timeTo?: string;
  label: string;
}

export interface UsageTrendRowLike {
  /** 이 칸의 모델별 몫 — 구서버는 없음 */
  models?: { model: string; count: number; credits: number }[];
  outside_credits?: number;
  bucket: string;
  count: number;
  credits: number;
  elapsed_seconds?: number;
}

export function averageCredits(row: Pick<UsageTrendRowLike, "count" | "credits" | "outside_credits">) {
  return row.count ? (row.credits - (row.outside_credits ?? 0)) / row.count : null;
}

function startOfDay(value: Date): Date {
  return new Date(value.getFullYear(), value.getMonth(), value.getDate());
}

function addDays(value: Date, amount: number): Date {
  const next = startOfDay(value);
  next.setDate(next.getDate() + amount);
  return next;
}

export function usageDateKey(value: Date): string {
  const year = value.getFullYear();
  const month = String(value.getMonth() + 1).padStart(2, "0");
  const day = String(value.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function shortDate(value: Date): string {
  return `${String(value.getMonth() + 1).padStart(2, "0")}.${String(value.getDate()).padStart(2, "0")}`;
}

const RECENT_DAYS = 60;

/** ‹ › 단추 — 고른 단위만큼 앞뒤로 옮긴 기준일. 월은 1일로 맞춰 31일 → 2월이 3월로 넘어가지 않게 한다. */
export function stepUsageAnchor(unit: UsagePeriodUnit, anchor: Date, step: 1 | -1): Date {
  const [y, m, d, h] = [anchor.getFullYear(), anchor.getMonth(), anchor.getDate(), anchor.getHours()];
  if (unit === "hour") return new Date(y, m, d, h + step);
  if (unit === "month") return new Date(y, m + step, 1, h);
  return new Date(y, m, d + step * (unit === "day" ? 1 : unit === "week" ? 7 : RECENT_DAYS), h);
}

export function getUsagePeriodRange(unit: UsagePeriodUnit, anchor: Date): UsagePeriodRange {
  const selected = startOfDay(anchor);
  let start = selected;
  let end = selected;
  let bucket: UsageTrendBucket = "day";

  let timeFrom: string | undefined;
  let timeTo: string | undefined;
  if (unit === "hour") {
    bucket = "minute";
    start = new Date(anchor.getFullYear(), anchor.getMonth(), anchor.getDate(), anchor.getHours(), 0, 0);
    end = new Date(anchor.getFullYear(), anchor.getMonth(), anchor.getDate(), anchor.getHours(), 59, 59);
    const hour = String(anchor.getHours()).padStart(2, "0");
    timeFrom = `${usageDateKey(selected)}T${hour}:00:00`;
    timeTo = `${usageDateKey(selected)}T${hour}:59:59`;
  } else if (unit === "day") {
    bucket = "hour";
  } else if (unit === "week") {
    const distanceFromMonday = (selected.getDay() + 6) % 7;
    start = addDays(selected, -distanceFromMonday);
    end = addDays(start, 6);
  } else if (unit === "month") {
    start = new Date(selected.getFullYear(), selected.getMonth(), 1);
    end = new Date(selected.getFullYear(), selected.getMonth() + 1, 0);
  } else if (unit === "recent") {
    start = addDays(selected, 1 - RECENT_DAYS);
  }

  const label = unit === "hour"
    ? `${selected.getFullYear()}.${shortDate(selected)} ${anchor.getHours()}시`
    : unit === "month"
      ? `${selected.getFullYear()}년 ${selected.getMonth() + 1}월`
      : start.getTime() === end.getTime()
        ? `${start.getFullYear()}.${shortDate(start)}`
        : `${start.getFullYear()}.${shortDate(start)} ~ ${end.getFullYear() === start.getFullYear() ? "" : `${end.getFullYear()}.`}${shortDate(end)}`;

  return {
    unit,
    bucket,
    start,
    end,
    dateFrom: usageDateKey(start),
    dateTo: usageDateKey(end),
    timeFrom,
    timeTo,
    label,
  };
}

export function fillUsageTrendBuckets(
  rows: UsageTrendRowLike[],
  range: UsagePeriodRange,
): UsageTrendRowLike[] {
  if (range.bucket !== "day" && rows.some((row) => !row.bucket.includes("T"))) {
    // 재시작 전 구백엔드는 minute/hour 요청을 day로 돌려준다. 값 자체는 숨기지 않는다.
    return rows;
  }

  const rowByBucket = new Map(rows.map((row) => [row.bucket, row]));
  const keys: string[] = [];
  if (range.bucket === "minute") {
    const hour = String(range.start.getHours()).padStart(2, "0");
    const prefix = `${usageDateKey(range.start)}T${hour}`;
    for (let minute = 0; minute < 60; minute += 1) {
      keys.push(`${prefix}:${String(minute).padStart(2, "0")}`);
    }
  } else if (range.bucket === "hour") {
    const day = usageDateKey(range.start);
    for (let hour = 0; hour < 24; hour += 1) {
      keys.push(`${day}T${String(hour).padStart(2, "0")}:00`);
    }
  } else {
    for (let cursor = range.start; cursor <= range.end; cursor = addDays(cursor, 1)) {
      keys.push(usageDateKey(cursor));
    }
  }

  return keys.map((bucket) => rowByBucket.get(bucket) || {
    bucket,
    count: 0,
    credits: 0,
    elapsed_seconds: 0,
  });
}

export function formatUsageTrendBucket(bucket: string, unit?: UsagePeriodUnit): string {
  if (bucket.includes("T")) return bucket.slice(11, 16);
  const month = Number(bucket.slice(5, 7));
  const day = Number(bucket.slice(8, 10));
  if (unit === "month") return String(day);
  if (unit === "week") return `${month}.${day}`;
  return bucket.slice(5);
}
