// 날짜 칸 — 숫자 직접 입력은 브라우저의 날짜 칸 그대로, 펼치는 달력만 앱의 것(CalendarPanel)이다.
// 표가 넘친 것을 자르므로 달력은 body 에 띄운다. 초점은 늘 칸이 쥔다 — 창의 초점 가두기(useModalFocus)가 body 의 달력을 밖으로 본다.
import { useEffect, useLayoutEffect, useRef, useState, type InputHTMLAttributes, type KeyboardEvent } from "react";
import { createPortal } from "react-dom";
import { usageDateKey } from "../../lib/usagePeriod";
import { useEscapeClose } from "../../lib/useEscapeClose";
import { CalendarIcon, CalendarPanel, monthStart, parseDateKey } from "./CalendarPanel";

const GAP = 6;
/** 날짜 글자의 앞뒤 — 다섯 자리 연도는 글자 비교로는 앞으로 나온다. */
const before = (a: string, b: string) => (a.length === b.length ? a < b : a.length < b.length);
const DAY_STEP: Record<string, number> = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -7, ArrowDown: 7 };

/** `clearable` = 비울 수 있는 날짜만 "지우기"를 보인다. `repickable` = 보이는 날짜를 다시 골라도 알린다(보이는 값이 저장된 값이 아닌 칸). */
export function DateField({ value, onValue, clearable = false, repickable = false, className, ...rest }: {
  value: string; // YYYY-MM-DD 또는 ""
  onValue: (value: string) => void;
  clearable?: boolean;
  repickable?: boolean;
} & Omit<InputHTMLAttributes<HTMLInputElement>, "value" | "onChange" | "onClick" | "onKeyDown" | "onBlur" | "type" | "min" | "max"> & { min?: string; max?: string }) {
  const { min, max } = rest;
  const inputRef = useRef<HTMLInputElement>(null);
  const popRef = useRef<HTMLDivElement>(null);
  const [opened, setOpen] = useState(false);
  const [month, setMonth] = useState(() => monthStart(new Date()));
  const [cursor, setCursor] = useState<string | null>(null); // 화살표로 옮기는 날
  const [at, setAt] = useState({ left: 0, top: 0 });
  const open = opened && !rest.disabled && !rest.readOnly;
  const today = usageDateKey(new Date());
  const blocked = (key: string) => Boolean((min && before(key, min)) || (max && before(max, key)));
  const showMonth = () => setMonth(monthStart(parseDateKey(value) ?? new Date()));
  const close = () => { setOpen(false); setCursor(null); };
  const show = () => {
    if (open || rest.disabled || rest.readOnly) return;
    showMonth();
    setOpen(true);
  };
  const pick = (next: string) => { close(); if (repickable || next !== value) onValue(next); };
  useEscapeClose(close, open, true, true); // 달력만 닫는다 — 뒤의 창은 그대로
  useEffect(() => { if (rest.disabled) close(); }, [rest.disabled]); // 저장하는 동안 잠겼다 풀린 칸에서 저절로 다시 펼치지 않게
  // 열린 동안 값이 바뀌면(앞서 고른 날의 저장 응답이 늦게 옴) 달과 화살표 기준을 새 값에 맞춘다 — 안 맞추면 옛 달의 날이 저장된다
  useEffect(() => { setCursor(null); showMonth(); }, [value]);

  useLayoutEffect(() => {
    if (!open) return;
    const place = () => {
      const box = inputRef.current?.getBoundingClientRect(), pop = popRef.current;
      if (!box || !pop) return;
      const { offsetWidth: width, offsetHeight: height } = pop;
      const below = box.bottom + GAP + height <= window.innerHeight - GAP;
      setAt({
        left: Math.max(GAP, Math.min(box.right - width, window.innerWidth - width - GAP)),
        top: below ? box.bottom + GAP : Math.max(GAP, box.top - height - GAP),
      });
    };
    // 칸을 담은 표·창이 스크롤되면 닫는다 — 칸이 화면 밖으로 나간 채 달력만 남아, 안 보이는 줄의 날짜를 고칠 수 있었다
    const closeOnScroll = (event: Event) => { if (event.target instanceof Node && event.target.contains(inputRef.current)) close(); };
    place();
    window.addEventListener("resize", place);
    window.addEventListener("scroll", closeOnScroll, true);
    return () => { window.removeEventListener("resize", place); window.removeEventListener("scroll", closeOnScroll, true); };
  }, [open]);

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (!open) {
      // 브라우저 달력을 여는 키 — 대신 앱 달력을 연다
      if (event.key === " " || event.key === "F4" || (event.altKey && event.key === "ArrowDown")) { event.preventDefault(); show(); }
      return;
    }
    if (event.key === "Enter") {
      event.preventDefault(); event.stopPropagation();
      if (cursor) pick(cursor); else close();
    } else if (DAY_STEP[event.key] || event.key === "PageUp" || event.key === "PageDown") {
      event.preventDefault();
      let from = parseDateKey(cursor ?? value) ?? new Date();
      // ‹ › 로 달을 옮겼으면 보이는 달의 같은 날부터 센다
      if (monthStart(from).getTime() !== month.getTime()) {
        from = new Date(month.getFullYear(), month.getMonth(), Math.min(from.getDate(), new Date(month.getFullYear(), month.getMonth() + 1, 0).getDate()));
      }
      const next = DAY_STEP[event.key]
        ? new Date(from.getFullYear(), from.getMonth(), from.getDate() + DAY_STEP[event.key])
        // 다음 달에 없는 날(31일)은 그 달 말일로
        : new Date(from.getFullYear(), from.getMonth() + (event.key === "PageUp" ? -1 : 1), Math.min(from.getDate(),
          new Date(from.getFullYear(), from.getMonth() + (event.key === "PageUp" ? 0 : 2), 0).getDate()));
      const key = usageDateKey(next);
      const inside = min && before(key, min) ? min : max && before(max, key) ? max : key;
      const date = parseDateKey(inside);
      if (!date || blocked(inside)) return; // 고를 수 있는 날이 없으면 제자리
      setCursor(inside);
      setMonth(monthStart(date));
    } else if (event.key === " " || event.key === "F4") {
      event.preventDefault();
    } else if (/^\d$/.test(event.key) || event.key === "Backspace" || event.key === "Delete") close(); // 직접 치기 시작 — 화살표를 칸(연·월·일 옮기기)에 돌려준다
  };

  return (
    <span className="date-field">
      <input {...rest} ref={inputRef} type="date" className={className} value={value} aria-haspopup="dialog" aria-expanded={open}
        onChange={(event) => { close(); onValue(event.target.value); }} onClick={show} onBlur={close} onKeyDown={onKeyDown} />
      <CalendarIcon />
      {open ? createPortal(
        // 누름이 초점을 가져가지 않게 막고, React 부모(줄·창 배경)로도 올리지 않는다
        <div ref={popRef} className="date-pop" role="dialog" aria-label="날짜 선택" style={at}
          onMouseDown={(event) => { event.preventDefault(); event.stopPropagation(); }} onClick={(event) => event.stopPropagation()}>
          <CalendarPanel month={month} onMonth={(next) => { setMonth(next); setCursor(null); }} isDisabled={blocked} onPick={pick}
            dayClass={(key) => `${key === value ? "range-start" : ""}${key === cursor ? " cursor" : ""}`.trim()} />
          <footer>
            {clearable ? <button type="button" className="clear" disabled={!value} onClick={() => pick("")}>지우기</button> : null}
            <button type="button" className="today" disabled={blocked(today)} onClick={() => pick(today)}>오늘</button>
          </footer>
          <span className="date-pop-live" aria-live="polite">{cursor}</span>
        </div>,
        document.body,
      ) : null}
    </span>
  );
}
