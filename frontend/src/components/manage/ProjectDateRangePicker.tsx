import { useEscapeClose } from "../../lib/useEscapeClose";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { CalendarIcon, CalendarPanel, monthStart, parseDateKey } from "./CalendarPanel";

export function ProjectDateRangePicker({
  startDate,
  dueDate,
  onChange,
}: {
  startDate?: string | null;
  dueDate?: string | null;
  onChange: (startDate: string, dueDate: string) => void;
}) {
  const rootRef = useRef<HTMLDivElement>(null);
  const popRef = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [down, setDown] = useState(false); // 위에 자리가 모자라 아래로 펼친다(설정 창 — CSS 는 위로 펼친다)
  const [phase, setPhase] = useState<"start" | "end">("start");
  // 위로 펼치는 자리(설정 창)에서 위에 자리가 모자라면 아래로 — 900×600 에서 달력 윗부분 88px 이 화면 밖이라 월 이동 ‹ › 와 제목에 닿지 못했다
  //  (23회차 격리 실측, 조작 규칙 50 — 실제로 남은 화면으로 잰다). 창을 줄여도 다시 잰다. 아래로 펼치는 자리에서는 같은 값이라 달라지지 않는다.
  useLayoutEffect(() => {
    if (!open) return;
    const fit = () => {
      const root = rootRef.current;
      const pop = popRef.current;
      if (root && pop) setDown(pop.offsetHeight + 8 > root.getBoundingClientRect().top - 7);
    };
    fit();
    window.addEventListener("resize", fit);
    return () => window.removeEventListener("resize", fit);
  }, [open]);
  const [viewMonth, setViewMonth] = useState(() => monthStart(parseDateKey(startDate) || new Date()));

  useEffect(() => {
    if (!open) return;
    const closeOutside = (event: PointerEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener("pointerdown", closeOutside);
    return () => document.removeEventListener("pointerdown", closeOutside);
  }, [open]);
  // 달력만 닫는다 — 같은 Esc 가 프로젝트 대화상자까지 닫아 쓰던 입력이 사라지던 것(2026-10-10 실측).
  useEscapeClose(() => setOpen(false), open, true, true);

  const openCalendar = (nextPhase: "start" | "end") => {
    const focusDate = parseDateKey(nextPhase === "end" ? dueDate : startDate)
      || parseDateKey(startDate)
      || new Date();
    setViewMonth(monthStart(focusDate));
    setPhase(nextPhase);
    setOpen(true);
  };

  const selectDate = (selected: string) => {
    if (phase === "start") {
      onChange(selected, dueDate && dueDate >= selected ? dueDate : "");
      setPhase("end");
      return;
    }
    if (!startDate || selected < startDate) {
      onChange(selected, "");
      setPhase("end");
      return;
    }
    onChange(startDate, selected);
    setOpen(false);
  };

  return (
    <div className="project-date-range" ref={rootRef}>
      <label className="manage-field">
        <span>시작일</span>
        <button
          type="button"
          className={`manage-date-button${open && phase === "start" ? " on" : ""}`}
          onClick={() => openCalendar("start")}
        >
          <span>{startDate || "연도-월-일"}</span><CalendarIcon />
        </button>
      </label>
      <label className="manage-field">
        <span>종료일</span>
        <button
          type="button"
          className={`manage-date-button${open && phase === "end" ? " on" : ""}`}
          onClick={() => openCalendar("end")}
        >
          <span>{dueDate || "연도-월-일"}</span><CalendarIcon />
        </button>
      </label>
      {open && (
        <div className={"project-range-popover" + (down ? " range-down" : "")} ref={popRef} role="dialog" aria-label="프로젝트 시작일과 종료일 선택">
          <CalendarPanel
            month={viewMonth}
            onMonth={setViewMonth}
            note={<p>{phase === "start" ? "시작일을 선택하세요" : "종료일을 선택하세요"}</p>}
            dayClass={(key) => [
              startDate && dueDate && key >= startDate && key <= dueDate ? "in-range" : "",
              key === startDate ? "range-start" : "",
              key === dueDate ? "range-end" : "",
            ].filter(Boolean).join(" ")}
            onPick={selectDate}
          />
          <footer>
            <span>{startDate || "시작일"} → {dueDate || "종료일"}</span>
            <button type="button" onClick={() => { onChange("", ""); setPhase("start"); }}>기간 지우기</button>
          </footer>
        </div>
      )}
    </div>
  );
}
