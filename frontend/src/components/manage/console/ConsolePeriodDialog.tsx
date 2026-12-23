// 프로젝트 기간 창 — 서브 표 '기간' 열의 달력 단추. 그 서브의 프로젝트마다 시작일·종료일을 적는다.
// 저장은 프로젝트 기획(planning)의 기존 API — 읽은 기획을 기준으로 두 칸만 바꿔 보내고, 409 면 기존 병합 창(savePlanning).
import { DateField } from "../DateField";
import { useModalFocus } from "../../../lib/keyGate";
import { useEscapeClose } from "../../../lib/useEscapeClose";
import { useEffect, useRef, useState } from "react";
import type { Planning } from "../types";
import { manageApi } from "../../../lib/manageApi";
import type { ConsoleSub } from "../../../lib/workspaceConsole";
import { ManageEditCancelled } from "../useManageEditConflict";

// baseline = 창을 열 때 읽은 기획. 저장은 언제나 이것을 기준으로 보낸다 — 그사이 다른 관리자가 바꿨으면 서버가 409 → 병합 창.
// (저장 직전에 다시 읽어 그 revision 에 옛 화면 날짜를 붙이면 충돌 없이 덮였다 — 2026-10-03 점검 CXF-1)
type Row = { id: string; name: string; start: string; due: string; days: string; initialStart: string; initialDue: string; initialDays: string;
  baseline?: Planning; state: "loading" | "ready" | "saving" | "saved" | "error"; error?: string };

const errorText = (reason: unknown) => String(reason).replace(/^Error:\s*/, "");

export function ConsolePeriodDialog({ sub, savePlanning, onClose, onSaved }: {
  sub: ConsoleSub;
  savePlanning: (projectId: string, baseline: Planning, body: Planning) => Promise<Planning>;
  onClose: () => void;
  onSaved: () => void;
}) {
  const [rows, setRows] = useState<Row[]>(() => sub.projects.map((p) => ({
    id: p.id, name: p.archived ? `${p.name} (보관)` : p.name, start: p.start_date ?? "", due: p.due_date ?? "", days: "",
    initialStart: p.start_date ?? "", initialDue: p.due_date ?? "", initialDays: "", state: "loading",
  })));
  const patch = (id: string, next: Partial<Row>) => setRows((cur) => cur.map((r) => (r.id === id ? { ...r, ...next } : r)));
  useEscapeClose(() => { if (!rows.some((row) => row.state === "saving")) onClose(); }); // 저장 중인 줄이 있으면 닫지 않는다(다른 콘솔 대화상자와 같게)
  const dialogRef = useRef<HTMLDivElement>(null);
  useModalFocus(dialogRef); // 초점도 창 안에 둔다 — Tab 이 뒤 화면으로 나가지 않는다(lib/keyGate '모달의 초점')
  useEffect(() => {
    let alive = true;
    for (const p of sub.projects) {
      manageApi.getPlanning(p.id).then((pl) => {
        const days = String(pl.archive_after_days ?? 30);
        const start = pl.start_date ?? "", due = pl.due_date ?? "";
        if (alive) patch(p.id, { start, due, days, initialStart: start, initialDue: due, initialDays: days, baseline: pl, state: "ready" });
      }).catch(() => alive && patch(p.id, { state: "error", error: "기획을 읽지 못했습니다 — 창을 닫았다가 다시 여세요." }));
    }
    return () => { alive = false; };
  }, [sub.projects]);
  const save = async (row: Row) => {
    const baseline = row.baseline;
    if (!baseline) return;
    if (row.start && row.due && row.start > row.due) { patch(row.id, { state: "error", error: "종료일이 시작일보다 앞입니다." }); return; }
    const days = Number(row.days);
    if (!Number.isInteger(days) || days < 1 || days > 3650) { patch(row.id, { state: "error", error: "자동 보관 일수는 1~3650 사이 정수입니다." }); return; }
    patch(row.id, { state: "saving", error: "" });
    try {
      const saved = await savePlanning(row.id, baseline, { ...baseline, start_date: row.start || null, due_date: row.due || null, archive_after_days: days });
      const savedDays = String(saved.archive_after_days ?? days);
      patch(row.id, { start: saved.start_date ?? "", due: saved.due_date ?? "", days: savedDays, initialStart: saved.start_date ?? "",
        initialDue: saved.due_date ?? "", initialDays: savedDays, baseline: saved, state: "saved" });
      onSaved();
    } catch (reason) {
      patch(row.id, { state: reason instanceof ManageEditCancelled ? "ready" : "error", error: reason instanceof ManageEditCancelled ? "" : errorText(reason) });
    }
  };
  return (
    <div className="credit-modal-backdrop" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div ref={dialogRef} className="wc-dialog wc-folder-dialog" role="dialog" aria-label="프로젝트 기간">
        <h3>프로젝트 기간 · {sub.name}</h3>
        <p>프로젝트마다 시작일·종료일과 작업 자동 보관 일수를 정합니다. 달력의 '기간'에 막대로 나옵니다. 작업 탭의 작업은 새 생성물이 이 일수만큼
          없으면 보관되며, 종료일 전에는 보관하지 않습니다.</p>
        {!rows.length ? <div className="wc-hint">이 서브에 연결된 프로젝트가 없습니다.</div> : null}
        {rows.map((row) => {
          const changed = row.start !== row.initialStart || row.due !== row.initialDue || row.days !== row.initialDays;
          return (
            <div key={row.id} className="wc-period-row">
              <div className="wc-folder-name">{row.name}</div>
              {/* 저장 중인 줄도 못 고친다 — 저장 응답이 그사이 고친 값을 덮었다(2026-10-10 점검). */}
              {/* 기획(baseline)을 받기 전에는 날짜도 못 고친다 — 늦게 온 응답이 입력을 덮었다(2026-10-03 Codex 코드 리뷰 A-3) */}
              <DateField clearable id={`wc-start-${row.id}`} value={row.start} disabled={!row.baseline || row.state === "saving"} aria-label={`${row.name} 시작일`} onValue={(start) => patch(row.id, { start, state: "ready" })} />
              <span className="wc-hint">~</span>
              <DateField clearable id={`wc-due-${row.id}`} value={row.due} min={row.start || undefined} disabled={!row.baseline || row.state === "saving"} aria-label={`${row.name} 종료일`} onValue={(due) => patch(row.id, { due, state: "ready" })} />
              <label className="wc-days" title="작업 자동 보관(일)"><input id={`wc-days-${row.id}`} type="number" min={1} max={3650} value={row.days}
                disabled={row.state === "loading" || row.state === "saving"} aria-label={`${row.name} 작업 자동 보관 일수`} onChange={(e) => patch(row.id, { days: e.target.value, state: "ready" })} />일</label>
              <button type="button" className="wc-btn" disabled={!changed || !row.baseline || row.state === "saving" || row.state === "loading"} onClick={() => void save(row)}>{row.state === "saving" ? "저장 중" : "저장"}</button>
              {row.state === "saved" ? <span className="wc-chip ok">저장됨</span> : null}
              {row.state === "error" || (!row.baseline && row.state !== "loading") ? <span className="wc-error">{row.error}</span> : null}
            </div>
          );
        })}
        <footer><button type="button" onClick={onClose}>닫기</button></footer>
      </div>
    </div>
  );
}
