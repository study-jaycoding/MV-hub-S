import { useEscapeClose } from "../../lib/useEscapeClose";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  getUsagePeriodRange,
  stepUsageAnchor,
  type UsagePeriodUnit,
  usageDateKey,
} from "../../lib/usagePeriod";
import { CalendarIcon, CalendarPanel, monthStart } from "./CalendarPanel";

const PERIOD_UNITS: { key: UsagePeriodUnit; label: string }[] = [
  { key: "hour", label: "시간" },
  { key: "day", label: "일" },
  { key: "week", label: "주" },
  { key: "month", label: "월" },
  { key: "recent", label: "60일" },
];

const MONTHS = Array.from({ length: 12 }, (_, index) => `${index + 1}월`);

function withAnchorTime(date: Date, anchor: Date): Date {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate(), anchor.getHours());
}

export function UsagePeriodPicker({
  unit,
  anchorDate,
  onUnitChange,
  onDateChange,
}: {
  unit: UsagePeriodUnit;
  anchorDate: Date;
  onUnitChange: (unit: UsagePeriodUnit) => void;
  onDateChange: (date: Date) => void;
}) {
  const rootRef = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [viewMonth, setViewMonth] = useState(() => monthStart(anchorDate));
  const range = useMemo(() => getUsagePeriodRange(unit, anchorDate), [anchorDate, unit]);
  const rangeStart = usageDateKey(range.start);
  const rangeEnd = usageDateKey(range.end);
  const selectedKey = usageDateKey(anchorDate);
  const today = new Date();
  const todayKey = usageDateKey(today);

  useEffect(() => {
    if (!open) return;
    const closeOnOutsideClick = (event: PointerEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener("pointerdown", closeOnOutsideClick);
    return () => document.removeEventListener("pointerdown", closeOnOutsideClick);
  }, [open]);
  useEscapeClose(() => setOpen(false), open, true, true); // 달력만 닫는다(겹 순서대로)

  const next = stepUsageAnchor(unit, anchorDate, 1);
  const step = (date: Date) => { onDateChange(date); setViewMonth(monthStart(date)); };

  return (
    <>
    <div className="uv-seg" role="group" aria-label="기간 단위">
      {PERIOD_UNITS.map((item) => (
        <button type="button" key={item.key} className={unit === item.key ? "on" : ""} aria-pressed={unit === item.key}
          onClick={() => onUnitChange(item.key)}>{item.label}</button>
      ))}
    </div>
    <div className="usage-period-picker" ref={rootRef}>
      <button type="button" className="uv-step" aria-label="이전 기간" onClick={() => step(stepUsageAnchor(unit, anchorDate, -1))}><svg aria-hidden="true" viewBox="0 0 24 24"><path d="m15 6-6 6 6 6" /></svg></button>
      <button
        type="button"
        className="usage-period-trigger"
        aria-expanded={open}
        aria-haspopup="dialog"
        onClick={() => {
          setViewMonth(monthStart(anchorDate));
          setOpen((current) => !current);
        }}
      >
        <CalendarIcon /><span>{range.label}</span><b><svg aria-hidden="true" viewBox="0 0 24 24"><path d="m6 9 6 6 6-6" /></svg></b>
      </button>
      <button type="button" className="uv-step" aria-label="다음 기간" disabled={range.end >= (unit === "hour" ? today : new Date(today.getFullYear(), today.getMonth(), today.getDate()))}
        onClick={() => step(unit === "hour" || next < today ? next : today)}><svg aria-hidden="true" viewBox="0 0 24 24"><path d="m9 6 6 6-6 6" /></svg></button>
      {open && (
        <div className={`usage-period-popover${unit === "hour" ? " with-hours" : ""}`} role="dialog" aria-label="사용량 기간 선택">
          {unit === "month" ? (
            <section className="usage-month-picker">
              <header>
                <button type="button" aria-label="이전 연도" onClick={() => setViewMonth(new Date(viewMonth.getFullYear() - 1, viewMonth.getMonth(), 1))}>‹</button>
                <strong>{viewMonth.getFullYear()}년</strong>
                <button type="button" aria-label="다음 연도" onClick={() => setViewMonth(new Date(viewMonth.getFullYear() + 1, viewMonth.getMonth(), 1))}>›</button>
              </header>
              <div className="usage-month-grid">
                {MONTHS.map((label, month) => {
                  const isSelected = anchorDate.getFullYear() === viewMonth.getFullYear() && anchorDate.getMonth() === month;
                  const isFuture = new Date(viewMonth.getFullYear(), month, 1) > new Date(today.getFullYear(), today.getMonth(), 1);
                  return (
                    <button
                      type="button"
                      key={label}
                      className={isSelected ? "selected" : ""}
                      disabled={isFuture}
                      onClick={() => {
                        onDateChange(new Date(viewMonth.getFullYear(), month, 1, anchorDate.getHours()));
                        setViewMonth(new Date(viewMonth.getFullYear(), month, 1));
                        setOpen(false);
                      }}
                    >
                      {label}
                    </button>
                  );
                })}
              </div>
            </section>
          ) : (
            <CalendarPanel
              month={viewMonth}
              onMonth={setViewMonth}
              isDisabled={(key) => key > todayKey}
              dayClass={(key) => [
                key >= rangeStart && key <= rangeEnd ? "in-range" : "",
                key === rangeStart ? "range-start" : "",
                key === rangeEnd ? "range-end" : "",
                key === selectedKey ? "selected" : "",
              ].filter(Boolean).join(" ")}
              onPick={(_, date) => {
                onDateChange(withAnchorTime(date, anchorDate));
                setViewMonth(monthStart(date));
                if (unit !== "hour") setOpen(false);
              }}
            />
          )}
          {unit === "hour" && (
            <aside className="usage-hour-list" aria-label="시간 선택">
              {Array.from({ length: 24 }, (_, hour) => (
                <button
                  type="button"
                  key={hour}
                  className={anchorDate.getHours() === hour ? "selected" : ""}
                  onClick={() => {
                    onDateChange(new Date(
                      anchorDate.getFullYear(), anchorDate.getMonth(), anchorDate.getDate(), hour,
                    ));
                    setOpen(false);
                  }}
                >
                  {String(hour).padStart(2, "0")}:00
                </button>
              ))}
            </aside>
          )}
        </div>
      )}
    </div>
    </>
  );
}
