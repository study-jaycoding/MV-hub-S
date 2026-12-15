import { useEffect, useRef, useState } from "react";
import { api } from "../../api";
import { isOperationContextCurrent } from "../../app/operationContext";
import { APP_EVENTS } from "../../lib/appEvents";
import { formatGenerationDateTime, generationStatusLabelFor } from "../../lib/generationDisplay";
import { useModalFocus } from "../../lib/keyGate";
import { thumbOf } from "../../lib/media";
import { modelDisplayName } from "../../lib/modelCatalog";
import { refSrc } from "../../lib/promptParts";
import { useCustomEvent } from "../../lib/useCustomEvent";
import { useEscapeClose } from "../../lib/useEscapeClose";
import type { OperationContext } from "../../shared/contracts/generation";
import type { EditHistory, Generation } from "../../types";
import { AssetSortMenu } from "../assets/AssetSortMenu";
import { CloseIcon, CompareIcon } from "../common/ViewIcons";
import { GenerationPending } from "../generation/GenerationPending";
import { editHistoryPrompt } from "./editPromptNotes";

type Version = EditHistory["versions"][number];
type Order = "date" | "branch";
const pending = (v: Version) => v.status === "pending" || v.status === "running";
const comparable = (v: Version) => v.status === "done" && !!v.assets[0]?.file_path && v.assets[0].type !== "audio";
/** 큰 칸에 연 판(Jay 12-15 시안 v2) — 고치는 판이 아닐 때만. number = 그 판 번호, editingNumber = 고치는 판 번호. */
export interface EditHistoryView { gen: Generation; number: number; editingNumber: number }

// 응답의 생성 순서로 번호를 먼저 고정한다. 숨김·잘림·순환이 있어도 같은 판을 두 번 그리지 않는다.
function ordered(versions: Version[], field: Order, dir: "asc" | "desc") {
  const list = versions.map((gen, index) => ({ gen, number: index + 1, depth: 0 }));
  if (dir === "desc") list.reverse();
  if (field === "date") return list;
  const children = new Map<string, typeof list>();
  for (const item of list) {
    const parent = item.gen.parent_gen_id;
    if (!parent) continue;
    if (!children.has(parent)) children.set(parent, []);
    children.get(parent)!.push(item);
  }
  const result: typeof list = [];
  const seen = new Set<string>();
  const visit = (item: typeof list[number], depth: number) => {
    if (seen.has(item.gen.id)) return;
    seen.add(item.gen.id);
    result.push({ ...item, depth });
    for (const child of children.get(item.gen.id) ?? []) visit(child, depth + 1);
  };
  const ids = new Set(versions.map(v => v.id));
  for (const item of list) if (!item.gen.parent_gen_id || !ids.has(item.gen.parent_gen_id)) visit(item, 0);
  for (const item of list) visit(item, 0);
  return result;
}

function EditReferences({ gen, close }: { gen: Generation; close: () => void }) {
  const dialog = useRef<HTMLDivElement>(null);
  useModalFocus(dialog);
  useEscapeClose(close, true, true, true);
  const images = gen.references.filter(r => r.type === "image");
  const [index, setIndex] = useState(0);
  const [broken, setBroken] = useState(false);
  const image = images[index];
  const url = image && (refSrc(image.file_path) || refSrc(image.source_url));
  return (
    <div ref={dialog} className="pe-ref-view" role="dialog" aria-modal="true" aria-label="수정에 보낸 그림"
      onMouseDown={event => { if (event.target === event.currentTarget) close(); }}>
      <button type="button" className="assets-x" aria-label="닫기" onClick={close}><CloseIcon /></button>
      {url && !broken ? <img src={url} alt="수정에 보낸 그림" onError={() => setBroken(true)} />
        : <p>보낸 그림을 불러올 수 없습니다</p>}
      {images.length > 1 && <div>{images.map((r, i) => (
        <button type="button" key={r.id + i} aria-pressed={index === i}
          onClick={() => { setBroken(false); setIndex(i); }}>{i + 1}</button>
      ))}</div>}
    </div>
  );
}

export function EditHistoryPanel({ source, refresh, context, onCompare, viewId, onView }: {
  source: Generation;
  refresh: number;
  context: OperationContext;
  onCompare?: (gens: Generation[]) => void;
  viewId?: string | null; // 큰 칸에 연 판(없으면 고치는 판)
  onView?: (view: EditHistoryView | null) => void; // null = 고치는 판으로 돌아가기
}) {
  const [history, setHistory] = useState<EditHistory | null>(null);
  const [failed, setFailed] = useState(false);
  const [tick, setTick] = useState(0);
  const [field, setField] = useState<Order>("date");
  const [dir, setDir] = useState<"asc" | "desc">("asc");
  const [picked, setPicked] = useState<string[]>([]);
  const [reference, setReference] = useState<string | null>(null);
  const reload = () => setTick(n => n + 1);
  const versions = history?.versions ?? [source];
  useCustomEvent(APP_EVENTS.editHistoryChanged, event => {
    const id = (event as CustomEvent<string>).detail;
    if (!id || versions.some(g => g.id === id || g.job_id === id)) reload();
  });
  useEffect(() => {
    let active = true;
    async function load() {
      if (!isOperationContextCurrent(context)) return;
      try {
        const data = await api.editHistory(source.id);
        if (!active || !isOperationContextCurrent(context)) return;
        setHistory(data);
        setPicked(ids => ids.filter(id => data.versions.some(v => v.id === id && comparable(v))));
        setFailed(false);
      } catch {
        if (active && isOperationContextCurrent(context)) setFailed(true);
      }
    }
    void load();
    return () => { active = false; };
  }, [source.id, context, refresh, tick]);
  const waiting = versions.some(pending);
  useEffect(() => {
    if (!waiting) return;
    const timer = window.setTimeout(reload, 30000);
    return () => window.clearTimeout(timer);
  }, [waiting, tick, refresh]);
  if (!isOperationContextCurrent(context)) return null;
  const numbers = new Map(versions.map((v, index) => [v.id, index + 1]));
  const selected = versions.filter(v => picked.includes(v.id) && comparable(v));
  const preview = versions.find(v => v.id === reference);
  const editingId = history?.focus_id ?? source.id;
  const openId = viewId ?? editingId;
  return (
    <aside className="pe-history" aria-label="수정 기록">
      <div className="pe-history-head">
        <AssetSortMenu<Order> field={field} dir={dir} onDir={setDir} onField={setField}
          fields={[{ key: "date", label: "날짜" }, { key: "branch", label: "분기" }]} />
        <button type="button" className="cmp-open-btn" disabled={selected.length !== 2 || !onCompare}
          onClick={() => onCompare?.(selected)}><CompareIcon />비교</button>
      </div>
      <div className="pe-history-list">
        {history?.local_source === false && <p>이 PC에 원본이 없어 새 수정은 기록에 연결되지 않습니다</p>}
        {history?.truncated && <p>현재 판을 포함해 최대 200개까지 표시합니다</p>}
        {ordered(versions, field, dir).map(({ gen, number, depth }) => {
          const selected = picked.includes(gen.id);
          const parent = gen.parent_gen_id && numbers.get(gen.parent_gen_id);
          const from = parent ? `v${parent}에서 고침` : gen.parent_hidden ? "이전 판을 볼 수 없음"
            : history && gen.parent_gen_id ? "이전 판에서 고침" : "";
          const prompt = gen.display_prompt || editHistoryPrompt(gen.prompt);
          const thumb = thumbOf(gen, 512);
          return (
            <div key={gen.id} className="pe-version" style={{ marginLeft: Math.min(depth, 6) * 12 }}>
              {/* 카드 = 큰 칸에 열기, 이름표 = 비교용 고르기(Jay 12-15 시안 v2) */}
              <button type="button" className="pe-version-pick" aria-label={`v${number} 열기`} aria-current={gen.id === openId || undefined}
                disabled={!comparable(gen) || !onView}
                onClick={() => onView?.(gen.id === editingId ? null
                  : { gen, number, editingNumber: numbers.get(editingId) ?? 1 })}>
                <span className={"pe-version-thumb" + (gen.id === openId ? " open" : "")}>
                  {gen.status === "done" && thumb ? <img src={thumb} alt="" loading="lazy" />
                    : <span className={`thumb-placeholder status-${gen.status}`}>{pending(gen) ? <GenerationPending gen={gen} />
                      : generationStatusLabelFor(gen.status, gen.error, gen.execution_phase)}</span>}
                  {gen.id === editingId && <span className="pe-editing">Editing</span>}
                </span>
                <span className="pe-version-prompt" title={prompt}>{prompt}</span>
                <small>{[from, modelDisplayName(gen.model, gen.params), formatGenerationDateTime(gen.created_at)].filter(Boolean).join(" · ")}</small>
              </button>
              <button type="button" className="pe-version-num" aria-label={`v${number} 선택`} aria-pressed={selected}
                disabled={!comparable(gen) || (!selected && picked.length === 2)}
                onClick={() => setPicked(ids => selected ? ids.filter(id => id !== gen.id) : [...ids, gen.id])}>v{number}</button>
              {from && <button className="pe-edit-ref" type="button"
                onClick={() => setReference(gen.id)}>Edit Ref</button>}
            </div>
          );
        })}
        {failed ? <button type="button" onClick={reload}>기록 다시 불러오기</button>
          : history && versions.length === 1 && <p>수정하면 여기에 쌓입니다</p>}
      </div>
      {preview && <EditReferences gen={preview} close={() => setReference(null)} />}
    </aside>
  );
}
