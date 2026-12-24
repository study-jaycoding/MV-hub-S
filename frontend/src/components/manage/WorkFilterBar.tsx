// 작업탭 노션식 필터 바 — 현재 표에 실제로 존재하는 프로젝트/에피소드/시퀀스/상태/생성자/모델
// 후보만 보여준다. 고정된 예전 상태 목록을 노출하지 않는다.
// 옵션 값은 현재 작업 목록에서 뽑는다. 전부 클라이언트 필터(백엔드 무관). 값 매칭은 '포함'(OR),
// 서로 다른 칩끼리는 AND.
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useMenuPlacement } from "../../lib/useMenuPlacement";
import { useOutsideMouseDown } from "../../lib/useOutsideMouseDown";
import { FilterIcon } from "../common/ViewIcons";
import { useEscapeClose } from "../../lib/useEscapeClose";
import { COLOR_OPTIONS, type ColorMap, colorKeyOf } from "./manageColors";
import {
  SELECTABLE_STATUSES,
  workActivityStatusLabel,
  WORK_FILTER_FIELDS,
  WORK_FILTER_LABELS,
  type Task,
  type WorkFilterField,
  type WorkFilters,
} from "./types";

interface Opt {
  value: string;
  label: string;
  color?: string;
}

// 필드별 선택 후보 목록 — 모든 후보를 현재 작업 데이터에서 만든다.
export function workFilterOptions(field: WorkFilterField, tasks: Task[]): Opt[] {
  if (field === "status") {
    const present = new Set(tasks.map((task) => task.status));
    return SELECTABLE_STATUSES
      .filter((status) => present.has(status.v))
      .map((status) => ({
        value: status.v,
        label: workActivityStatusLabel(status.v),
        color: status.color,
      }));
  }
  const set = new Set<string>();
  for (const t of tasks) {
    if (field === "project") {
      if (t.project_name) set.add(t.project_name);
    } else if (field === "episode") {
      if (t.name) set.add(t.name);
    } else if (field === "sequence") {
      if (t.sequence) set.add(t.sequence);
    } else if (field === "creator") {
      for (const c of t.creators || []) set.add(c);
    } else if (field === "model") {
      for (const cut of t.cuts || []) set.add(cut.model?.trim() || "알 수 없음");
    }
  }
  return [...set].sort().map((v) => ({ value: v, label: v }));
}

export function WorkSearchBox({ value, onChange }: { value: string; onChange: (value: string) => void }) {
  return (
    <div className="work-search">
      <span className="work-search-ic">🔍</span>
      <input value={value} placeholder="검색" onChange={(e) => onChange(e.target.value)} />
      {value && (
        <button className="work-search-x" title="지우기" onClick={() => onChange("")}>
          ✕
        </button>
      )}
    </div>
  );
}

export function WorkFilterBar({
  tasks,
  filters,
  onChange,
  colorMap,
  onSetColor,
  renderHeader,
}: {
  tasks: Task[];
  filters: WorkFilters;
  onChange: (f: WorkFilters) => void;
  colorMap: ColorMap;
  onSetColor: (field: string, value: string, key: string) => void;
  renderHeader: (filterButton: ReactNode) => ReactNode;
}) {
  const [openField, setOpenField] = useState<WorkFilterField | null>(null);
  const [addOpen, setAddOpen] = useState(false);
  const closePopups = useCallback(() => {
    setOpenField(null);
    setAddOpen(false);
  }, []);
  const wrap = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const optionsByField = useMemo(
    () => Object.fromEntries(
      WORK_FILTER_FIELDS.map((field) => [field, workFilterOptions(field, tasks)]),
    ) as Record<WorkFilterField, Opt[]>,
    [tasks],
  );
  const availableFields = WORK_FILTER_FIELDS.filter(
    (field) => filters.active.includes(field) || optionsByField[field].length > 0,
  );
  const inactive = availableFields.filter((field) => !filters.active.includes(field));

  const open = (addOpen && inactive.length > 0) || (openField !== null && filters.active.includes(openField));
  useEffect(() => {
    if (!open && (addOpen || openField !== null)) closePopups();
  }, [open, addOpen, openField, closePopups]);
  useOutsideMouseDown(wrap, closePopups, open, undefined, true);
  useEscapeClose(() => { trigger.current?.focus(); closePopups(); }, open, true, true);
  const pos = useMenuPlacement(open, wrap, trigger, menu, "down", [openField, tasks]);
  const menuProps = { ref: menu, style: pos ? {
    top: pos.top ?? "auto", bottom: pos.bottom ?? "auto", left: pos.left, maxHeight: pos.maxHeight,
    minWidth: Math.min(200, pos.maxWidth), maxWidth: pos.maxWidth, overflow: "auto",
  } : undefined };

  const addField = (f: WorkFilterField) => {
    onChange({ ...filters, active: [...filters.active, f] });
    setAddOpen(false);
    setOpenField(f); // 추가하자마자 값 선택 팝업 열기
  };
  const removeField = (f: WorkFilterField) => {
    onChange({
      ...filters,
      active: filters.active.filter((x) => x !== f),
      values: { ...filters.values, [f]: [] },
    });
    if (openField === f) setOpenField(null);
  };
  const toggleValue = (f: WorkFilterField, v: string) => {
    const cur = filters.values[f] ?? [];
    const next = cur.includes(v) ? cur.filter((x) => x !== v) : [...cur, v];
    onChange({ ...filters, values: { ...filters.values, [f]: next } });
  };

  return (
    <>
      {renderHeader(
        <div ref={addOpen ? wrap : undefined} className="work-chip-wrap work-add-wrap">
          <button
            ref={addOpen ? trigger : undefined}
            type="button"
            className={"work-icon-btn work-chip-add" + (filters.active.length ? " has" : "")}
            onClick={() => { setOpenField(null); setAddOpen((o) => !o); }}
            disabled={!inactive.length}
            title={inactive.length ? "필터 추가" : "모든 필터를 쓰는 중"}
            aria-label="필터 추가"
            aria-expanded={addOpen && inactive.length > 0}
          >
            <FilterIcon />
            {filters.active.length ? <span className="work-icon-badge">{filters.active.length}</span> : null}
          </button>
          {addOpen && inactive.length > 0 && (
            <>
              <div className="work-pop-backdrop" onClick={() => setAddOpen(false)} />
              <div {...menuProps} className="work-pop work-pop-add">
                <div className="work-pop-head">필터 기준</div>
                {inactive.map((f) => (
                  <button key={f} className="work-pop-item" onClick={() => addField(f)}>
                    {WORK_FILTER_LABELS[f]}
                  </button>
                ))}
              </div>
            </>
          )}
        </div>,
      )}
      {filters.active.length > 0 && (
        <div className="work-filterbar">
          <div className="work-chips">
            {filters.active.map((f) => {
              const sel = filters.values[f] ?? [];
              return (
                <div key={f} className="work-chip-wrap" ref={openField === f ? wrap : undefined}>
                  <button
                    ref={openField === f ? trigger : undefined}
                    aria-expanded={openField === f}
                    className={"work-chip" + (sel.length ? " on" : "")}
                    onClick={() => { setAddOpen(false); setOpenField((c) => (c === f ? null : f)); }}
                  >
                    <span className="work-chip-label">{WORK_FILTER_LABELS[f]}</span>
                    {sel.length > 0 && <span className="work-chip-count">{sel.length}</span>}
                    <span className="work-chip-caret">▾</span>
                  </button>
                  <button className="work-chip-x" title="필터 제거" onClick={() => removeField(f)}>
                    ✕
                  </button>
                  {openField === f && (
                    <WorkFilterPopup
                      menuProps={menuProps}
                      field={f}
                      opts={optionsByField[f]}
                      selected={sel}
                      colorMap={colorMap}
                      onToggle={(v) => toggleValue(f, v)}
                      onSetColor={(v, key) => onSetColor(f, v, key)}
                      onClear={() => onChange({ ...filters, values: { ...filters.values, [f]: [] } })}
                      onClose={() => setOpenField(null)}
                    />
                  )}
                </div>
              );
            })}
          </div>
        </div>
      )}
    </>
  );
}

function WorkFilterPopup({
  menuProps,
  field,
  opts,
  selected,
  colorMap,
  onToggle,
  onSetColor,
  onClear,
  onClose,
}: {
  menuProps: React.ComponentPropsWithRef<"div">;
  field: WorkFilterField;
  opts: Opt[];
  selected: string[];
  colorMap: ColorMap;
  onToggle: (v: string) => void;
  onSetColor: (v: string, key: string) => void;
  onClear: () => void;
  onClose: () => void;
}) {
  const [q, setQ] = useState("");
  const [colorFor, setColorFor] = useState<string | null>(null); // 색 메뉴 열린 값
  const canColor = field !== "status"; // 상태는 자체 색이라 제외
  const shown = useMemo(
    () => (q ? opts.filter((o) => o.label.toLowerCase().includes(q.toLowerCase())) : opts),
    [opts, q],
  );
  return (
    <>
      <div className="work-pop-backdrop" onClick={onClose} />
      <div {...menuProps} className="work-pop">
        <input
          className="work-pop-search"
          value={q}
          placeholder="값 검색"
          onChange={(e) => setQ(e.target.value)}
          autoFocus
        />
        <div className="work-pop-list">
          {!shown.length && <div className="work-pop-empty">값 없음</div>}
          {shown.map((o) => {
            const cur = colorMap[colorKeyOf(field, o.value)];
            const curHex = COLOR_OPTIONS.find((c) => c.key === cur)?.hex;
            return (
              <div key={o.value} className="work-pop-optrow">
                <label className="work-pop-opt">
                  <input
                    type="checkbox"
                    checked={selected.includes(o.value)}
                    onChange={() => onToggle(o.value)}
                  />
                  {o.color && <span className="status-dot" style={{ background: o.color }} />}
                  {canColor && curHex && (
                    <span className="status-dot" style={{ background: curHex }} />
                  )}
                  <span className="work-pop-opt-txt">{o.label}</span>
                </label>
                {canColor && (
                  <button
                    className="work-pop-dots"
                    title="색 지정"
                    onClick={() => setColorFor((v) => (v === o.value ? null : o.value))}
                  >
                    ⋯
                  </button>
                )}
                {canColor && colorFor === o.value && (
                  <div className="work-color-menu">
                    {COLOR_OPTIONS.map((c) => (
                      <button
                        key={c.key}
                        className="work-color-item"
                        onClick={() => {
                          onSetColor(o.value, c.key);
                          setColorFor(null);
                        }}
                      >
                        <span
                          className="work-color-sw"
                          style={{
                            background: c.hex || "transparent",
                            borderColor: c.hex || "var(--border)",
                          }}
                        />
                        {c.label}
                        {(cur || "default") === c.key && <span className="work-color-chk">✓</span>}
                      </button>
                    ))}
                  </div>
                )}
              </div>
            );
          })}
        </div>
        {selected.length > 0 && (
          <button className="work-pop-clear" onClick={onClear}>
            선택 해제 ({selected.length})
          </button>
        )}
      </div>
    </>
  );
}
