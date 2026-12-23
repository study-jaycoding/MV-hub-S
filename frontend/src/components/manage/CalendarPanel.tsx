// 달력 판 하나 — 사용량 기간·프로젝트 기간·날짜 칸(DateField)이 같이 쓴다(Jay 2026-12-23 달력 통일).
import type { ReactNode } from "react";
import { usageDateKey } from "../../lib/usagePeriod";

const WEEKDAYS = ["일", "월", "화", "수", "목", "금", "토"];

export const monthStart = (value: Date) => new Date(value.getFullYear(), value.getMonth(), 1);

export function parseDateKey(value?: string | null): Date | null {
  // 연도를 치는 중간값(0002·0202)과 다섯 자리 연도는 날짜로 보지 않는다 — Date 가 0~99년을 1900년대로 바꾸고, 글자로 비교하는 min/max 도 어긋난다
  if (!/^[1-9]\d{3}-\d{2}-\d{2}$/.test(value ?? "")) return null;
  const [year, month, day] = value!.split("-").map(Number);
  return new Date(year, month - 1, day);
}

export function CalendarIcon() {
  return (
    <svg aria-hidden="true" viewBox="0 0 20 20">
      <path d="M5 3v3m10-3v3M3 8h14M4 5h12v12H4z" />
    </svg>
  );
}

export function CalendarPanel({ month, onMonth, dayClass, isDisabled, onPick, note }: {
  month: Date; // 보이는 달의 1일
  onMonth: (month: Date) => void;
  dayClass: (key: string) => string; // range-start·range-end·in-range·selected·cursor
  isDisabled?: (key: string) => boolean;
  onPick: (key: string, date: Date) => void;
  note?: ReactNode;
}) {
  const year = month.getFullYear(), index = month.getMonth();
  const todayKey = usageDateKey(new Date());
  const days = Array.from({ length: 42 }, (_, i) => new Date(year, index, 1 - month.getDay() + i));
  return (
    <section className="usage-calendar">
      <header>
        <button type="button" aria-label="이전 달" onClick={() => onMonth(new Date(year, index - 1, 1))}>‹</button>
        <strong>{year}년 {index + 1}월</strong>
        <button type="button" aria-label="다음 달" onClick={() => onMonth(new Date(year, index + 1, 1))}>›</button>
      </header>
      {note}
      <div className="usage-calendar-weekdays">{WEEKDAYS.map((weekday) => <span key={weekday}>{weekday}</span>)}</div>
      <div className="usage-calendar-days">
        {days.map((date) => {
          const key = usageDateKey(date);
          return (
            <button type="button" key={key} disabled={!parseDateKey(key) || isDisabled?.(key)}
              className={[date.getMonth() !== index ? "outside" : "", key === todayKey ? "today" : "", dayClass(key)].filter(Boolean).join(" ")}
              aria-label={`${date.getFullYear()}-${date.getMonth() + 1}-${date.getDate()}`} onClick={() => onPick(key, date)}>{date.getDate()}</button>
          );
        })}
      </div>
    </section>
  );
}
