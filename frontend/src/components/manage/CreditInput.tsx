// 크레딧 입력칸 — 늘 테두리 있는 상자 + 옆에 뜨는 숫자 패드(Jay 2026-12-23). 한 칸짜리 창은 CreditInput 을, 표는 useCreditGrid 를 쓴다.
// 진짜 <input> 이 초점을 계속 쥔다 — 패드는 누르는 단추일 뿐이라 키보드 입력·읽어 주기는 그대로다.
import { useLayoutEffect, useRef, useState, type InputHTMLAttributes, type RefObject } from "react";
import { createPortal } from "react-dom";
import { formatDecimal, formatThousands } from "../../lib/creditPlan";
import { acceptCredit, isRefused, parseCreditPaste, typeCreditKey } from "../../lib/creditInput";
import { useEscapeClose } from "../../lib/useEscapeClose";

const INTEGER_KEYS = ["7", "8", "9", "⌫", "4", "5", "6", "C", "1", "2", "3", "확인", "00", "0", "000"];
const DECIMAL_KEYS = ["7", "8", "9", "⌫", "4", "5", "6", "C", "1", "2", "3", ".", "00", "0", "000", "확인"];
const KEY_LABELS: Record<string, string> = { "⌫": "한 글자 지우기", C: "모두 지우기", ".": "소수점" };
const GAP = 8;

export const showCredit = (raw: string, decimals: boolean) => (decimals ? formatDecimal(raw) : formatThousands(raw));
/** 치는 중의 값 — 정수 칸에 친 점, 두 번 친 점도 숨기지 않는다. 숨기면 다른 수로 읽힌다 */
export const showTyped = (raw: string, decimals: boolean) => (/\..*\./.test(raw) ? raw : showCredit(raw, decimals || raw.includes(".")));

export function CreditPad({ anchor, title, text, placeholder, decimals, onKey, onConfirm, onCancel }: {
  anchor: RefObject<HTMLElement | null>;
  title: string;
  text: string; // 쉼표를 넣은 지금 값
  placeholder: string;
  decimals: boolean;
  onKey: (key: string) => void;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const padRef = useRef<HTMLDivElement>(null);
  const [at, setAt] = useState({ left: 0, top: 0 });
  useEscapeClose(onCancel, true, true, true); // 패드가 떠 있으면 Esc 는 입력만 취소한다 — 뒤의 창은 닫지 않는다
  useLayoutEffect(() => {
    const place = () => {
      const box = anchor.current?.getBoundingClientRect(), pad = padRef.current;
      if (!box || !pad) return;
      const { offsetWidth: width, offsetHeight: height } = pad;
      const right = box.right + GAP, left = box.left - width - GAP;
      const beside = right + width <= window.innerWidth - GAP || left >= GAP;
      setAt({
        left: right + width <= window.innerWidth - GAP ? right : Math.max(GAP, beside ? left : Math.min(box.left, window.innerWidth - width - GAP)),
        // 옆에 자리가 없으면 칸을 가리지 않게 아래(없으면 위)로
        top: beside ? Math.max(GAP, Math.min(box.top - 34, window.innerHeight - height - GAP))
          : box.bottom + GAP + height <= window.innerHeight ? box.bottom + GAP : Math.max(GAP, box.top - height - GAP),
      });
    };
    place();
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    return () => { window.removeEventListener("resize", place); window.removeEventListener("scroll", place, true); };
  }, [anchor]);
  return createPortal(
    // 누름이 초점을 가져가지 않게 막고, React 부모(칸·창 배경)의 누름 처리로도 올리지 않는다
    <div ref={padRef} className="credit-pad" role="group" aria-label="숫자 패드" style={at} onMouseDown={(event) => { event.preventDefault(); event.stopPropagation(); }}>
      <div className="credit-pad-title">{title}</div>
      <div className={"credit-pad-value" + (text ? "" : " empty")}>{text || placeholder}</div>
      <div className="credit-pad-keys">
        {(decimals ? DECIMAL_KEYS : INTEGER_KEYS).map((key) => (
          <button key={key} type="button" tabIndex={-1} aria-label={KEY_LABELS[key]}
            className={key === "확인" ? (decimals ? "ok" : "ok tall") : KEY_LABELS[key] ? "sub" : undefined}
            onClick={() => (key === "확인" ? onConfirm() : onKey(key))}>{key}</button>
        ))}
      </div>
    </div>,
    document.body,
  );
}

/** 한 칸짜리 창의 크레딧 칸 — 저장은 그 창의 단추가 한다. `onValue` 는 쉼표 없는 글자를 준다. */
export function CreditInput({ value, onValue, padTitle, decimals = false, onEnter, className, ...rest }: {
  value: string;
  onValue: (raw: string) => void;
  padTitle: string;
  decimals?: boolean;
  onEnter?: () => void;
} & Omit<InputHTMLAttributes<HTMLInputElement>, "value" | "onChange" | "onFocus" | "onBlur" | "onKeyDown" | "onClick" | "type">) {
  const inputRef = useRef<HTMLInputElement>(null);
  const startRef = useRef(value); // Esc 로 돌아갈 값 — 패드를 연 때의 것
  const [open, setOpen] = useState(false);
  const show = () => { if (!open) { startRef.current = value; setOpen(true); } };
  // 넣을 수 없는 값 — 여기서만 보이고 부모에게는 처음 값을 준다. 칸을 나가면 처음 값으로 돌아간다
  const [stray, setStray] = useState<string | null>(null);
  const raw = stray ?? value.replace(/,/g, "");
  const type = (next: string) => {
    if (!isRefused(next, decimals)) { setStray(null); onValue(next); return; }
    if (stray === null && value !== startRef.current) onValue(startRef.current.replace(/,/g, ""));
    setStray(next);
  };
  const shown = showTyped(raw, decimals);
  return (
    <>
      <input {...rest} ref={inputRef} type="text" inputMode={decimals ? "decimal" : "numeric"} autoComplete="off"
        className={"credit-input" + (className ? ` ${className}` : "")} value={shown} aria-invalid={stray !== null || undefined}
        onFocus={show} onClick={show} onBlur={() => { setOpen(false); setStray(null); }}
        onChange={(event) => {
          // 받을 수 없는 입력(부호·글자)은 받지 않는다 — 지워서 받으면 다른 수가 된다(조작 규칙 43)
          const next = acceptCredit(event.target.value);
          if (next === null) return;
          show();
          type(next);
        }}
        onPaste={(event) => {
          // 여러 줄은 이어 붙어, "1,5" 는 쉼표가 빠져 다른 수가 된다 — 한 값이 아니면 받지 않는다
          const { values, error } = parseCreditPaste(event.clipboardData.getData("text/plain"), decimals);
          if (error || values.length !== 1) event.preventDefault();
        }}
        onKeyDown={(event) => { if (event.key === "Enter") { setOpen(false); setStray(null); if (stray === null) onEnter?.(); } }} />
      {open && !rest.disabled && !rest.readOnly ? (
        <CreditPad anchor={inputRef} title={stray === null ? padTitle : "넣을 수 없는 값입니다"} text={shown} placeholder={rest.placeholder ?? ""} decimals={decimals}
          onKey={(key) => type(typeCreditKey(raw, key, decimals))}
          onConfirm={() => { setOpen(false); setStray(null); }}
          onCancel={() => { onValue(startRef.current.replace(/,/g, "")); setOpen(false); setStray(null); }} />
      ) : null}
    </>
  );
}
