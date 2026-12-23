// 표의 크레딧 열 — 여러 칸을 골라 한꺼번에 넣고, 바뀐 칸을 모아 두었다가 [N명 저장]에서만 보낸다(Jay 2026-12-23).
// 여기는 입력만 안다. 저장 방법·확인·충돌은 부르는 표가 정하고, 결과를 saved·fail 로 돌려준다 — 실패한 입력은 지우지 않는다.
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { acceptCredit, cleanCredit, creditText, parseCreditPaste, pressPadKey, SKIPPED } from "../../lib/creditInput";
import { CreditPad, showCredit } from "./CreditInput";

export interface CreditCell<B> {
  key: string;
  name: string;
  value: number | null;
  empty: string; // 비어 있음의 뜻 — '제한 없음'·'자동'
  base: B; // 고치기 시작할 때의 서버 원문. 저장이 이것과 견줘 남의 변경을 알아본다
  locked?: boolean; // 지금은 못 넣는다(저장 중 · 서버에서 지워진 줄) — 고르기·붙여넣기에서 자리만 차지한다
}
/** before = 고치기 시작할 때의 값. 칸마다 시작한 때가 달라 원문(base)과 함께 넘긴다 */
export interface CreditChange<B> { key: string; name: string; value: number | null; before: number | null; base: B }
interface Draft<B> { name: string; text: string; before: string; base: B }
interface GridState<B> {
  drafts: Record<string, Draft<B>>;
  failed: Record<string, string>;
  // 고른 칸(한 칸이면 입력 중). keys 는 고른 그때의 칸 — 다시 읽어 줄이 끼어들거나 빠져도 바뀌지 않는다.
  // cells = 여러 칸에 첫 숫자를 친 때의 원문
  pick: { from: string; to: string; keys: string[]; cells?: Record<string, CreditCell<B>> } | null;
  buffer: string | null; // 여러 칸에 넣으려고 치는 값. null = 아직 안 침
  message: string;
}

const REFUSED = "넣을 수 없는 값이라 받지 않았습니다"; // 비움("")으로 바꾸면 한도·할당이 지워진다
const valueOfText = (text: string) => (text === "" ? null : Number(text));

export function useCreditGrid<B>(options: {
  field: string;
  unit: string;
  decimals?: boolean;
  cells: CreditCell<B>[] | null; // 넣을 수 있는 칸 전부(거르기 전). null = 아직 못 읽음
  order: { readonly current: (string | null)[] }; // 보이는 줄 차례. null = 넣을 수 없는 줄('—')
  onDirty: (key: string, dirty: boolean) => void;
  settling?: boolean; // 다른 저장의 결과를 기다리는 중 — 그동안 사라진 칸은 되돌아올 수 있어 입력을 버리지 않는다
}) {
  const { cells, order, unit, field, decimals = false } = options;
  const [state, setState] = useState<GridState<B>>({ drafts: {}, failed: {}, pick: null, buffer: null, message: "" });
  // 처리기는 한 사건 안에서 이어 불린다(초점 이동 = 앞 칸 확정 + 새 칸 고르기) — 그리기 전의 최신 값을 여기서 읽는다
  const now = useRef(state);
  const draggingRef = useRef(false);
  const startRef = useRef<{ draft?: Draft<B>; failed?: string }>({}); // Esc 로 돌아갈 상태
  const update = (patch: Partial<GridState<B>>) => { now.current = { ...now.current, ...patch }; setState(now.current); };

  const cellOf = (key: string) => cells?.find((cell) => cell.key === key);
  const textOf = (key: string) => now.current.drafts[key]?.text ?? creditText(cellOf(key)?.value ?? null);
  const canPut = (key: string | null): key is string => { const cell = key === null ? undefined : cellOf(key); return Boolean(cell && !cell.locked); };
  const rangeOf = (key: string): string[] => now.current.pick?.keys ?? [key];
  const put = (entries: [string, string][], message = "") => {
    const drafts = { ...now.current.drafts }, failed = { ...now.current.failed };
    for (const [key, text] of entries) {
      const cell = now.current.pick?.cells?.[key] ?? cellOf(key);
      if (!cell && !drafts[key]) continue;
      const before = drafts[key]?.before ?? creditText(cell!.value);
      delete failed[key];
      // 글자로 비교한다 — 숫자로 비교하면 "100." 이 100 과 같아 점을 친 순간 편집이 취소된다(2026-10-03 L3-2)
      if (text === before) delete drafts[key];
      else drafts[key] = { name: cell?.name ?? drafts[key].name, text, before, base: drafts[key]?.base ?? cell!.base };
      options.onDirty(key, Boolean(drafts[key]));
    }
    update({ drafts, failed, message });
  };
  /** 이 칸에 들어오기 전의 상태로 — 고친 적이 없던 칸은 지금 서버 값을 보인다 */
  const restore = (key: string, message = now.current.message) => {
    const { draft, failed: reason } = startRef.current;
    const drafts = { ...now.current.drafts }, failed = { ...now.current.failed };
    if (draft) drafts[key] = draft; else delete drafts[key];
    if (reason) failed[key] = reason; else delete failed[key];
    update({ drafts, failed, message });
    options.onDirty(key, Boolean(draft));
  };
  /** 치던 것을 확정하고 고르기를 푼다. 넣을 수 없는 값이면 들어오기 전으로 되돌린다 */
  const commit = () => {
    const { pick, buffer, drafts, message } = now.current;
    if (!pick) return;
    if (pick.keys.length > 1) {
      const text = buffer === null ? null : cleanCredit(buffer, decimals);
      if (text !== null) put(pick.keys.map((key) => [key, text]));
      else if (buffer !== null) update({ message: REFUSED });
    } else if (drafts[pick.from]) {
      const text = cleanCredit(drafts[pick.from].text, decimals);
      if (text === null) restore(pick.from, REFUSED);
      else if (text !== drafts[pick.from].text) put([[pick.from, text]], message);
    }
    update({ pick: null, buffer: null });
  };
  const pickOne = (key: string) => {
    startRef.current = { draft: now.current.drafts[key], failed: now.current.failed[key] };
    update({ pick: { from: key, to: key, keys: [key] }, buffer: null, message: "" });
  };
  /** 처음 칸에서 여기까지 — 치던 것은 먼저 확정한다 */
  const pickTo = (to: string) => {
    const from = now.current.pick?.from;
    if (!from) return;
    commit();
    const a = order.current.indexOf(from), b = order.current.indexOf(to);
    const keys = a < 0 || b < 0 ? [from] : order.current.slice(Math.min(a, b), Math.max(a, b) + 1).filter(canPut);
    update({ pick: { from, to, keys }, buffer: null });
  };
  /** 고른 여러 칸에 넣을 값을 친다. 첫 누름에서 칸마다의 원문을 고정한다 */
  const typeMany = (key: string) => {
    const { pick, buffer } = now.current;
    if (!pick) return;
    const raw = buffer ?? "";
    // 정수 칸에 친 소수점은 빼지 않고 그대로 둔다 — 빼면 "1.5" 가 모든 칸에 15 로 들어간다. 확정할 때 통째로 거절된다
    const next = !decimals && key !== "C" && key !== "⌫" && (key === "." || raw.includes(".")) ? raw + key : pressPadKey(raw, key, decimals);
    if (buffer === null && next === "" && key !== "C" && key !== "⌫") return; // 받지 않은 누름은 '비움'이 아니다
    const cells = pick.cells ?? Object.fromEntries(pick.keys.flatMap((item) => { const cell = cellOf(item); return cell ? [[item, cell]] : []; }));
    update({ pick: { ...pick, cells }, buffer: next, message: !decimals && next.includes(".") ? REFUSED : "" });
  };
  /** Esc */
  const cancel = () => {
    const { pick } = now.current;
    if (pick && pick.keys.length === 1) restore(pick.from);
    update({ pick: null, buffer: null });
  };
  const forget = (keys: string[], message = now.current.message) => {
    const drafts = { ...now.current.drafts }, failed = { ...now.current.failed };
    for (const key of keys) { delete drafts[key]; delete failed[key]; options.onDirty(key, false); }
    update({ drafts, failed, message });
  };

  // 그사이 넣을 수 없게 된 칸(그룹에서 빠짐·그룹 전체 방식으로 바뀜)의 입력은 저장할 수 없다 — 말하고 뺀다
  const lost = cells && !options.settling ? Object.keys(state.drafts).filter((key) => !cellOf(key)) : [];
  const lostKey = lost.join("\n");
  useEffect(() => {
    if (!lostKey) return;
    const keys = lostKey.split("\n");
    forget(keys, `넣을 수 없게 된 칸의 입력을 뺐습니다: ${keys.map((key) => now.current.drafts[key]?.name ?? key).join(", ")}`);
  // eslint-disable-next-line react-hooks/exhaustive-deps -- 없어진 칸이 바뀔 때만
  }, [lostKey]);

  const changedKeys = Object.keys(state.drafts);
  return {
    state, unit, field, decimals, textOf, rangeOf, canPut, commit, cancel, pickOne, pickTo, typeMany, put,
    cellOf, draggingRef, update,
    order,
    now,
    count: changedKeys.length,
    unsaved: changedKeys.length > 0 || state.buffer !== null, // 여러 칸에 치는 중(확인 전)도 잃으면 안 되는 입력이다
    hidden: () => changedKeys.filter((key) => !order.current.includes(key)).length, // 검색·필터에 가려진 바뀐 칸
    /** 저장할 것 — 치던 칸을 확정한 뒤에 읽는다 */
    takeChanges: (): CreditChange<B>[] => {
      commit();
      // 한 칸이라도 넣을 수 없는 글이면 보내지 않는다 — NaN 은 JSON 에서 null(=할당 삭제)이 된다
      if (Object.values(now.current.drafts).some(({ text }) => cleanCredit(text, decimals) === null)) { update({ message: REFUSED }); return []; }
      return Object.entries(now.current.drafts).filter(([key]) => canPut(key)).map(([key, draft]) => ({
        key, name: draft.name, value: valueOfText(draft.text), before: valueOfText(draft.before), base: draft.base,
      }));
    },
    /** 저장됐다 — 그사이 또 고친 칸은 남긴다 */
    saved: (changes: CreditChange<B>[]) => forget(changes.filter(({ key, value }) => now.current.drafts[key]?.text === creditText(value)).map(({ key }) => key)),
    fail: (changes: CreditChange<B>[], reason: string) => update({
      failed: { ...now.current.failed, ...Object.fromEntries(changes.filter(({ key }) => now.current.drafts[key]).map(({ key }) => [key, reason])) },
    }),
    /** 같은 줄의 다른 칸을 내가 저장했다 — 새 원문에서 이어 간다(내 저장을 남의 변경으로 묻지 않게).
     *  이 칸의 값을 그사이 남이 바꿨으면 처음 원문을 지킨다 — 옮기면 남의 값을 묻지 않고 덮는다. */
    rebase: (key: string, base: B, value: number | null) => {
      const draft = now.current.drafts[key];
      if (draft && draft.before === creditText(value)) update({ drafts: { ...now.current.drafts, [key]: { ...draft, base } } });
    },
    revert: () => { update({ pick: null, buffer: null }); forget(Object.keys(now.current.drafts), "되돌렸습니다"); },
    reset: () => { forget(Object.keys(now.current.drafts), ""); update({ pick: null, buffer: null }); },
  };
}
export type CreditGrid<B> = ReturnType<typeof useCreditGrid<B>>;

export function CreditGridCell<B>({ grid, cellKey, placeholder, disabled: off }: { grid: CreditGrid<B>; cellKey: string; placeholder: string; disabled: boolean }) {
  const inputRef = useRef<HTMLInputElement>(null);
  const boxRef = useRef<HTMLSpanElement>(null);
  const { state, decimals } = grid;
  const cell = grid.cellOf(cellKey), disabled = off || Boolean(cell?.locked);
  const name = cell?.name ?? "", draft = state.drafts[cellKey], failed = state.failed[cellKey];
  const active = state.pick?.from === cellKey;
  const range = state.pick ? grid.rangeOf(state.pick.from) : [];
  const many = range.length > 1, selected = many && range.includes(cellKey);
  const text = selected && state.buffer !== null ? state.buffer : grid.textOf(cellKey);
  const show = (raw: string) => showCredit(raw, decimals || raw.includes(".")); // 정수 칸에 친 점도 보인다 — 숨기면 15 로 읽힌다

  // 잠기거나 사라진 칸은 초점을 잃어도 blur 가 오지 않을 수 있다 — 치던 값을 확정하고 패드를 거둔다
  const leaveRef = useRef(() => {});
  leaveRef.current = () => { if (grid.now.current.pick?.from === cellKey) grid.commit(); };
  useLayoutEffect(() => { if (disabled) leaveRef.current(); }, [disabled]);
  useEffect(() => () => leaveRef.current(), []);

  const close = () => { grid.commit(); inputRef.current?.blur(); };
  const press = (key: string) => {
    if (grid.rangeOf(cellKey).length > 1) grid.typeMany(key);
    else {
      const before = grid.textOf(cellKey), next = pressPadKey(before, key, decimals);
      if (next !== before) grid.put([[cellKey, next]]); // 받지 않은 누름은 고친 것이 아니다 — 실패 표시를 지우지 않는다
      else if (/\d/.test(key)) grid.update({ message: REFUSED });
    }
  };
  const paste = (pasted: string) => {
    const { values, error } = parseCreditPaste(pasted, decimals);
    if (error) { grid.update({ message: error }); return; }
    const keys = grid.rangeOf(cellKey);
    grid.commit(); // 건너뛸 줄(—)에는 치던 값이 남아야 한다 — 먼저 확정한다
    const [first] = values;
    if (values.length === 1) { if (first !== null) grid.put(keys.filter(grid.canPut).map((key) => [key, first])); }
    else {
      const from = Math.max(0, grid.order.current.findIndex((key) => key !== null && keys.includes(key)));
      const over = from + values.length - grid.order.current.length;
      grid.put(values.flatMap((value, index) => { const key = grid.order.current[from + index]; return value !== null && grid.canPut(key ?? null) ? [[key, value] as [string, string]] : []; }),
        over > 0 ? `아래에 칸이 없어 마지막 ${over}개는 넣지 않았습니다` : "");
    }
    grid.update({ pick: null, buffer: null });
  };

  return (
    <span ref={boxRef} className={"credit-cell" + (selected ? " sel" : active ? " edit" : "") + (draft ? " new" : "") + (failed ? " failed" : "")}
      onMouseDown={(event) => {
        if (disabled || event.button !== 0) return;
        const pick = grid.now.current.pick;
        if (event.shiftKey && pick && pick.from !== cellKey) {
          event.preventDefault(); // 초점은 처음 칸에 둔다
          grid.pickTo(cellKey);
          return;
        }
        grid.draggingRef.current = true;
        window.addEventListener("mouseup", () => { grid.draggingRef.current = false; }, { once: true });
        const input = inputRef.current!;
        if (document.activeElement === input) {
          if (!pick || grid.rangeOf(cellKey).length > 1) { grid.commit(); grid.pickOne(cellKey); }
          return;
        }
        event.preventDefault(); // 글자 긁기가 시작되면 칸 끌기가 되지 않는다
        input.focus();
        input.setSelectionRange(input.value.length, input.value.length);
      }}
      onMouseEnter={() => {
        const pick = grid.now.current.pick;
        if (!grid.draggingRef.current || disabled || !pick || pick.to === cellKey) return;
        grid.pickTo(cellKey);
      }}>
      {draft ? <span className="credit-cell-before">전 {draft.before === "" ? cell?.empty : showCredit(draft.before, decimals)}</span> : null}
      <input ref={inputRef} type="text" inputMode={decimals ? "decimal" : "numeric"} maxLength={decimals ? undefined : 11} autoComplete="off"
        aria-label={`${name} ${grid.field}`} placeholder={placeholder} value={show(text)} disabled={disabled}
        aria-invalid={failed ? true : undefined} title={failed}
        onFocus={() => { if (grid.now.current.pick?.from !== cellKey) grid.pickOne(cellKey); }}
        onBlur={(event) => {
          if (document.activeElement === event.currentTarget) return; // 다른 프로그램(엑셀)으로 간 것 — 고른 칸을 그대로 둔다
          leaveRef.current();
        }}
        onChange={(event) => {
          // 받을 수 없는 입력(정수 칸의 소수점·부호·글자)은 받지 않는다 — 지워서 받으면 다른 수가 된다("1.5" → 15, 조작 규칙 43)
          const next = acceptCredit(event.target.value, text, decimals);
          if (next === null) { grid.update({ message: REFUSED }); return; }
          if (grid.now.current.pick?.from !== cellKey) { grid.commit(); grid.pickOne(cellKey); }
          if (grid.rangeOf(cellKey).length > 1) return;
          grid.put([[cellKey, next]]);
        }}
        onKeyDown={(event) => {
          if (event.key === "Enter") { event.preventDefault(); close(); return; }
          if (grid.rangeOf(cellKey).length < 2 || event.ctrlKey || event.metaKey || event.altKey) return;
          if (/^[\d.]$/.test(event.key)) press(event.key);
          else if (event.key === "Backspace") press("⌫");
          else if (event.key === "Delete") press("C");
          else if (event.key.length > 1) return; // Tab·방향키 등은 그대로
          event.preventDefault();
        }}
        onCopy={(event) => {
          const keys = grid.rangeOf(cellKey), { selectionStart, selectionEnd } = event.currentTarget;
          if (keys.length < 2 && selectionStart !== selectionEnd) return; // 긁어 둔 글자는 그대로 복사
          event.preventDefault();
          // 사이의 넣을 수 없는 줄도 자리를 남긴다 — 빼면 붙여넣을 때 한 칸씩 밀린다
          const at = grid.order.current.flatMap((key, index) => (key !== null && keys.includes(key) ? [index] : []));
          const lines = at.length ? grid.order.current.slice(at[0], at[at.length - 1] + 1) : keys;
          const typed = keys.length > 1 ? grid.now.current.buffer : null; // 아직 확인 전이면 화면에 보이는 그 값
          event.clipboardData.setData("text/plain", lines.map((key) => (key === null || !keys.includes(key) ? SKIPPED : (typed ?? grid.textOf(key)) || (grid.cellOf(key)?.empty ?? ""))).join("\r\n"));
          grid.update({ message: `${keys.length}칸 복사됨` });
        }}
        onCut={(event) => { if (grid.rangeOf(cellKey).length > 1) event.preventDefault(); }}
        onPaste={(event) => { event.preventDefault(); paste(event.clipboardData.getData("text/plain")); }} />
      {active && !disabled ? (
        <CreditPad anchor={boxRef} decimals={decimals} title={many ? `${range.length}칸에 같은 값` : `${name} ${grid.field}`}
          text={show(many ? state.buffer ?? "" : text)} placeholder={many && state.buffer === null ? "숫자 입력" : cell?.empty ?? ""}
          onKey={press} onConfirm={close}
          onCancel={() => {
            grid.cancel();
            inputRef.current?.blur();
          }} />
      ) : null}
    </span>
  );
}

/** 표 아래 줄 — 지금 무엇을 하는 중인지와 [되돌리기]·[N명 저장] */
export function CreditGridBar<B>({ grid, busy, offline, hint, onSave }: { grid: CreditGrid<B>; busy: boolean; offline: boolean; hint?: string; onSave: (changes: CreditChange<B>[]) => void }) {
  const { state, unit, count } = grid;
  const hidden = grid.hidden();
  const picked = state.pick ? grid.rangeOf(state.pick.from) : [];
  const failed = Object.keys(state.failed).length;
  const veiled = hidden ? ` (안 보이는 ${hidden}${unit} 포함)` : "";
  const reason = picked.length === 1 ? state.failed[picked[0]] : undefined; // 들어가 있는 칸의 실패 까닭 — 마우스 없이도 읽히게
  const waiting = offline && count > 0; // 서버 연결 확인이 실패한 동안 — 입력은 두고 저장만 막는다(Jay 2026-12-23 A안)
  const text = waiting ? `서버 연결 확인 중 · 입력 ${count}${unit}${unit === "명" ? "은" : "는"} 그대로 있습니다. 연결되면 저장할 수 있습니다` : state.message || reason
    || (failed ? `${failed}${unit} 저장하지 못했습니다${veiled} · 입력은 그대로 있습니다`
      : picked.length > 1 ? `${picked.length}칸 선택 · Ctrl+C 복사 · Ctrl+V 붙여넣기`
        : count ? `${count}${unit} 바뀜${veiled} · 아직 저장 전`
          : state.pick ? `${grid.cellOf(state.pick.from)?.name ?? ""} 입력 중 · Enter 확인` : hint);
  if (!text && !count) return null;
  return (
    <div className="credit-grid-bar">
      <span role="status" className={waiting ? "wait" : failed && !state.message ? "bad" : undefined}>{text}</span>
      {count ? <>
        <button type="button" disabled={busy} onClick={grid.revert}>되돌리기</button>
        <button type="button" className="go" disabled={busy || offline} onClick={() => { const changes = grid.takeChanges(); if (changes.length) onSave(changes); }}>{busy ? "저장 중" : `${count}${unit} 저장`}</button>
      </> : null}
    </div>
  );
}
