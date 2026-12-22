// 캘린더 — 두 모드를 토글한다(공통: 월 이동 상태·헤더).
//  · 생성자별: 왼쪽=생성자, 가로 날짜축. 그 생성자가 그날 만든 생성물(컷)을 미니 썸네일로.
//    "누가 언제 무엇을 만들었나" 뷰(작업 타임라인 아님).
//  · 월간: 일반 달력(주=행)에 작업 기간(시작~마감)을 막대로. "시퀀스가 언제 시작해 끝났나" 뷰.
import { useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { kstDay } from "../../lib/dateGroups";
import { getLang, useT } from "../../lib/i18n";
import { MediaThumbnail } from "../MediaThumbnail";
import { PersonIcon } from "../common/ViewIcons";
import { WorkCutCorner } from "./CutThumbs";
import { BOARD_STATUS_VALUES } from "./KanbanBoard";
import { MonthlyTaskCalendar } from "./MonthlyTaskCalendar";
import { statusColor, workActivityStatusLabel, type Cut, type WorkViewProps } from "./types";
import { cutHasPreview, cutLocalId, privateCutLabel } from "./taskPreviews";

type CalMode = "creator" | "month";
export type CreatorDayFolder = { key: string; year: number; month: number; day: number; heading: string };
type OpenCreatorDay = (day: CreatorDayFolder, opener: HTMLButtonElement) => void;

function parseYMD(s?: string | null): { y: number; m: number; d: number } | null {
  if (!s) return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(s);
  return m ? { y: +m[1], m: +m[2] - 1, d: +m[3] } : null;
}

export function CalendarView({ tasks, thumb, disabled, myUid, onOpenFolder, onOpenCreatorDay }:
  WorkViewProps & { onOpenCreatorDay?: OpenCreatorDay }) {
  const t = useT();
  const today = new Date();
  const [anchor, setAnchor] = useState({ y: today.getFullYear(), m: today.getMonth() });
  const [mode, setMode] = useState<CalMode>("month");

  const prev = () => setAnchor((a) => (a.m === 0 ? { y: a.y - 1, m: 11 } : { y: a.y, m: a.m - 1 }));
  const next = () => setAnchor((a) => (a.m === 11 ? { y: a.y + 1, m: 0 } : { y: a.y, m: a.m + 1 }));
  const goToday = () => setAnchor({ y: today.getFullYear(), m: today.getMonth() });

  return (
    <div className={"work-cal" + (mode === "month" ? " is-month" : "")}>
      <header className="work-cal-head">
        <span className="work-cal-month">
          {new Intl.DateTimeFormat(getLang(), { year: "numeric", month: "long" }).format(new Date(anchor.y, anchor.m))}
        </span>
        <div className="work-cal-nav">
          <button type="button" onClick={prev} title={t("이전 달")} aria-label={t("이전 달")}>‹</button>
          <button type="button" onClick={next} title={t("다음 달")} aria-label={t("다음 달")}>›</button>
          <button type="button" onClick={goToday}>{t("오늘")}</button>
        </div>
        {mode === "month" && (
          <div className="work-cal-legend">
            {BOARD_STATUS_VALUES.map((status) => (
              <span key={status}><i style={{ backgroundColor: statusColor(status) }} />
                {status === "in_progress" && getLang() === "en" ? t("생성 중") : t(workActivityStatusLabel(status))}
              </span>
            ))}
          </div>
        )}
        <div className="work-cal-modes">
          <button type="button" className={mode === "month" ? "on" : ""} aria-pressed={mode === "month"} onClick={() => setMode("month")}>
            {t("월간")}
          </button>
          <button type="button" className={mode === "creator" ? "on" : ""} aria-pressed={mode === "creator"} onClick={() => setMode("creator")}>
            {t("생성자별")}
          </button>
        </div>
      </header>

      {mode === "month" ? (
        <MonthlyTaskCalendar anchor={anchor} tasks={tasks} onOpenFolder={onOpenFolder} />
      ) : (
        <CreatorCalendarBody anchor={anchor} tasks={tasks} thumb={thumb} disabled={disabled} myUid={myUid}
          onOpenCreatorDay={onOpenCreatorDay} />
      )}
    </div>
  );
}

// 생성자별 행 집계(순수) — 집계 키(creator_uid 우선)를 결과에 실어 준다. 표시 이름(name)은 서로 다른
// 생성자끼리 같을 수 있어 React key 로 쓰면 두 사람의 행이 하나로 섞인다(집계 자체는 uid 로 갈라져 있음).
export function creatorCalendarRows(
  tasks: WorkViewProps["tasks"],
  year: number,
  month: number,
): { key: string; name: string; byDay: Record<number, Cut[]>; total: number }[] {
  const map = new Map<string, { name: string; cuts: Cut[]; seen: Set<string> }>();
  for (const t of tasks) {
    for (const c of t.cuts || []) {
      const key = c.creator_uid || c.creator_name || "미상";
      let e = map.get(key);
      if (!e) {
        e = { name: c.creator_name || "미상", cuts: [], seen: new Set() };
        map.set(key, e);
      }
      if (!e.seen.has(c.id)) {
        e.seen.add(c.id);
        e.cuts.push(c);
      }
    }
  }
  return [...map.entries()].map(([key, e]) => {
    const byDay: Record<number, Cut[]> = {};
    let total = 0;
    for (const c of e.cuts) {
      const d = parseYMD(kstDay(c.created_at)); // 한국 날짜 칸(서버셋 설계 ②)
      if (!d || d.y !== year || d.m !== month) continue;
      (byDay[d.d] ||= []).push(c);
      total += 1;
    }
    return { key, name: e.name, byDay, total };
  });
}

function CreatorCalendarBody({
  anchor,
  tasks,
  thumb,
  disabled,
  myUid,
  onOpenCreatorDay,
}: {
  anchor: { y: number; m: number };
  tasks: WorkViewProps["tasks"];
  thumb: WorkViewProps["thumb"];
  disabled: WorkViewProps["disabled"];
  myUid?: string | null;
  onOpenCreatorDay?: OpenCreatorDay;
}) {
  const t = useT();
  const today = new Date();
  const daysInMonth = new Date(anchor.y, anchor.m + 1, 0).getDate();
  const todayNumber = today.getFullYear() === anchor.y && today.getMonth() === anchor.m ? today.getDate() : null;
  const weekday = new Intl.DateTimeFormat(getLang(), { weekday: "short" });
  const monthDay = new Intl.DateTimeFormat(getLang(), { month: "long", day: "numeric" });
  const days = Array.from({ length: daysInMonth }, (_, i) => {
    const number = i + 1;
    const date = new Date(anchor.y, anchor.m, number);
    const dow = date.getDay();
    return {
      number,
      weekday: weekday.format(date),
      label: monthDay.format(date),
      classes: (number === todayNumber ? " today" : "") + (dow === 0 || dow === 6 ? " weekend" : ""),
    };
  });
  const scrollRef = useRef<HTMLDivElement>(null);
  const todayRef = useRef<HTMLDivElement>(null);
  const nameHeadRef = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const scroll = scrollRef.current;
    if (!scroll) return;
    const revealToday = () => {
      const cell = todayRef.current;
      if (!cell) return;
      const trackLeft = nameHeadRef.current?.getBoundingClientRect().right ?? 0;
      const viewRight = scroll.getBoundingClientRect().left + scroll.clientWidth;
      const bounds = cell.getBoundingClientRect();
      if (bounds.left < trackLeft || bounds.right > viewRight) {
        scroll.scrollLeft += bounds.left - trackLeft - Math.max(0, (viewRight - trackLeft - bounds.width) / 2);
      }
    };
    if (!todayRef.current) {
      scroll.scrollLeft = 0;
      return;
    }
    revealToday();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(revealToday);
    observer.observe(scroll);
    return () => observer.disconnect();
  }, [anchor, todayNumber]);

  // 모든 작업의 컷을 생성자별로 모은다(중복 컷 id 제거 — 여러 작업에 걸칠 수 있음).
  const creators = useMemo(
    () => creatorCalendarRows(tasks, anchor.y, anchor.m),
    [tasks, anchor.y, anchor.m],
  );

  return (
    <div className="work-cal-scroll" ref={scrollRef} role="region" title={t("생성일 기준")} aria-label={t("생성일 기준")}>
      <div className="work-cal-table" style={{ "--cal-days": daysInMonth } as CSSProperties}>
        <div className="work-cal-row work-cal-headrow">
          <div className="work-cal-name work-cal-namehead" ref={nameHeadRef}>{t("생성자")}</div>
          <div className="work-cal-track">
            {days.map((d) => (
              <div
                key={d.number}
                ref={d.number === todayNumber ? todayRef : undefined}
                className={"work-cal-daycell" + d.classes}
              >
                <span>{d.number}</span>
                <small>{d.weekday}</small>
              </div>
            ))}
          </div>
        </div>

        {creators.map((cr) => (
          <div key={cr.key} className="work-cal-row">
            <div className="work-cal-name" title={cr.name}>
              <PersonIcon />
              <span className="work-cal-name-txt">{cr.name === "미상" ? t("미상") : cr.name}</span>
              <span className="work-cal-name-count">{cr.total}</span>
            </div>
            <div className="work-cal-track">
              {days.map((d) => {
                const cuts = cr.byDay[d.number];
                const className = "work-cal-gencell" + d.classes;
                if (!cuts) return <div key={d.number} className={className} />;
                const first = cuts.find(cutHasPreview) || cuts[0];
                const localId = cutLocalId(first);
                const off = !!localId && disabled.has(localId);
                const heading = `${cr.name === "미상" ? t("미상") : cr.name} · ${d.label}`;
                const countLabel = t("{count}개").replace("{count}", String(cuts.length));
                return (
                  <div key={d.number} className={className}>
                    <button type="button" className="work-cal-day-button" aria-haspopup="dialog"
                      aria-label={`${heading} · ${countLabel}`} title={`${heading} · ${countLabel}`}
                      onClick={(event) => onOpenCreatorDay?.({
                        key: cr.key, year: anchor.y, month: anchor.m, day: d.number, heading,
                      }, event.currentTarget)}>
                      <span className={"work-cut" + (off ? " deactivated" : "")}>
                        {cutHasPreview(first) ? <MediaThumbnail
                          thumb={thumb(first.thumb, first.file_path, first.media_type)}
                          isVideo={first.media_type === "video"}
                          src={first.media_type === "video" ? first.file_path ?? undefined : undefined}
                          fallback={<span className="work-cut-ph" />}
                        /> : <span className="work-cut-private-calendar" title={t(privateCutLabel(first, myUid))}>
                          {t(first.creator_uid === myUid ? "미리보기 없음" : "미공유")}
                        </span>}
                        <WorkCutCorner cut={first} />
                      </span>
                      <span className="work-cal-gen-count">{cuts.length}</span>
                    </button>
                  </div>
                );
              })}
            </div>
          </div>
        ))}
        {!creators.length && <div className="manage-empty">{t("생성물이 없습니다.")}</div>}
      </div>
    </div>
  );
}
