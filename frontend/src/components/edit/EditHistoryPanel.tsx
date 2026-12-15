import { useEffect, useRef, useState } from "react";
import { api } from "../../api";
import { isOperationContextCurrent } from "../../app/operationContext";
import { EDIT_STATE_FEATURE, hubHasFeature } from "../../lib/hubFeatures";
import { useT } from "../../lib/i18n";
import type { SavedEditState } from "../../shared/contracts/editState";
import { APP_EVENTS } from "../../lib/appEvents";
import { formatGenerationDateTime, generationStatusLabelFor } from "../../lib/generationDisplay";
import { thumbOf } from "../../lib/media";
import { modelDisplayName } from "../../lib/modelCatalog";
import { useCustomEvent } from "../../lib/useCustomEvent";
import type { OperationContext } from "../../shared/contracts/generation";
import type { EditHistory, Generation } from "../../types";
import { AssetSortMenu } from "../assets/AssetSortMenu";
import { CompareIcon } from "../common/ViewIcons";
import { GenerationPending } from "../generation/GenerationPending";
import { editHistoryPrompt } from "./editPromptNotes";

type Version = EditHistory["versions"][number];
type Order = "date" | "branch";
const pending = (v: Version) => v.status === "pending" || v.status === "running";
const comparable = (v: Version) => v.status === "done" && !!v.assets[0]?.file_path && v.assets[0].type !== "audio";

// 응답의 생성 순서로 이름표를 먼저 고정한다. 숨김·잘림·순환이 있어도 같은 판을 두 번 그리지 않는다.
function ordered(versions: Version[], field: Order, dir: "asc" | "desc") {
  const list = versions.map((gen) => ({ gen, depth: 0 }));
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

// 이름표(Jay 12-15 시안 v3) — 수정 부모가 없는 첫 판은 Original, 수정본부터 v1·v2(생성 순).
export function versionLabels(versions: Version[]) {
  let n = 0;
  return new Map(versions.map(v => [v.id, v.parent_gen_id || v.parent_hidden ? `v${++n}` : "Original"]));
}

export function EditHistoryPanel({ source, refresh, context, onCompare, onOpen, onRestore, onCurrentLabel }: {
  source: Generation;
  refresh: number;
  context: OperationContext;
  onCompare?: (gens: Generation[]) => void;
  onOpen?: (gen: Generation) => void; // 카드 누름 = 그 판을 고친다(없으면 누를 수 없음)
  onRestore?: (version: Generation, base: Generation, state?: SavedEditState) => void; // Edit — base = 그 수정을 한 판
  onCurrentLabel?: (label: string) => void; // 창 위 'vN 고치는 중'
}) {
  const t = useT();
  const [restoreError, setRestoreError] = useState("");
  const restoreTicket = useRef(0);
  const restoreHandler = useRef(onRestore);
  restoreHandler.current = onRestore;
  useEffect(() => () => { restoreTicket.current++; }, [context, source.id]);
  const [history, setHistory] = useState<EditHistory | null>(null);
  const [failed, setFailed] = useState(false);
  const [tick, setTick] = useState(0);
  const [field, setField] = useState<Order>("date");
  const [dir, setDir] = useState<"asc" | "desc">("asc");
  const [picked, setPicked] = useState<string[]>([]);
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
  const labels = versionLabels(versions);
  const editingId = history?.focus_id ?? source.id;
  const currentLabel = history ? labels.get(editingId) : undefined;
  useEffect(() => { if (currentLabel) onCurrentLabel?.(currentLabel); }, [currentLabel, onCurrentLabel]);
  if (!isOperationContextCurrent(context)) return null;
  const hasState = (version: Version) => history?.local_source !== false &&
    version.has_edit_state && hubHasFeature(EDIT_STATE_FEATURE);
  async function restoreVersion(version: Version, base?: Generation) {
    const ticket = ++restoreTicket.current;
    const current = () => ticket === restoreTicket.current && isOperationContextCurrent(context);
    setRestoreError("");
    if (!hasState(version)) {
      if (base) onRestore?.(version, base);
      return;
    }
    try {
      const { state, parent_gen_id } = await api.editState(version.id);
      if (!current()) return;
      if (parent_gen_id !== version.parent_gen_id || state.v !== 1) throw new Error();
      // 최대 200판 밖에 있는 부모는 권한 확인을 거친 id 로 한 번 더 받는다.
      const parent = base ?? await api.getGeneration(parent_gen_id);
      if (!current()) return;
      if (parent.id !== parent_gen_id || !comparable(parent) || parent.assets[0].type !== state.kind) {
        setRestoreError(t("수정 원본 파일을 열 수 없습니다"));
        return;
      }
      restoreHandler.current?.(version, parent, state);
    } catch {
      if (current()) setRestoreError(t("수정 상태를 불러오지 못했습니다. 이전 판을 확인해 주세요"));
    }
  }
  const selected = versions.filter(v => picked.includes(v.id) && comparable(v));
  return (
    <aside className="pe-history" aria-label="수정 기록">
      <div className="pe-history-head">
        <AssetSortMenu<Order> field={field} dir={dir} onDir={setDir} onField={setField}
          fields={[{ key: "date", label: "날짜" }, { key: "branch", label: "분기" }]} />
        <button type="button" className="cmp-open-btn" disabled={selected.length !== 2 || !onCompare}
          onClick={() => onCompare?.(selected)}><CompareIcon />비교</button>
      </div>
      <div className="pe-history-list">
        {restoreError && <p role="alert">{restoreError}</p>}
        {history?.local_source === false && <p>이 PC에 원본이 없어 새 수정은 기록에 연결되지 않습니다</p>}
        {history?.truncated && <p>현재 판을 포함해 최대 200개까지 표시합니다</p>}
        {ordered(versions, field, dir).map(({ gen, depth }) => {
          const label = labels.get(gen.id)!;
          const selected = picked.includes(gen.id);
          const base = gen.parent_gen_id ? versions.find(v => v.id === gen.parent_gen_id) : undefined;
          const parent = base && labels.get(base.id);
          const from = parent ? `${parent}에서 고침` : gen.parent_hidden ? "이전 판을 볼 수 없음"
            : history && gen.parent_gen_id ? "이전 판에서 고침" : "";
          const prompt = gen.display_prompt || editHistoryPrompt(gen.prompt);
          const thumb = thumbOf(gen, 512);
          return (
            <div key={gen.id} className="pe-version" style={{ marginLeft: Math.min(depth, 6) * 12 }}>
              {/* 카드 = 그 판을 고친다, 이름표 = 비교용 고르기, Edit = 그 수정 되살리기(Jay 12-15 시안 v3) */}
              <button type="button" className="pe-version-pick" aria-label={`${label} 고치기`} aria-current={gen.id === editingId || undefined}
                disabled={!comparable(gen) || !onOpen}
                onClick={() => { restoreTicket.current++; if (gen.id !== editingId) onOpen?.(gen); }}>
                <span className={"pe-version-thumb" + (gen.id === editingId ? " open" : "")}>
                  {gen.status === "done" && thumb ? <img src={thumb} alt="" loading="lazy" />
                    : <span className={`thumb-placeholder status-${gen.status}`}>{pending(gen) ? <GenerationPending gen={gen} />
                      : generationStatusLabelFor(gen.status, gen.error, gen.execution_phase)}</span>}
                </span>
                <span className="pe-version-prompt" title={prompt}>{prompt}</span>
                <small>{[from, modelDisplayName(gen.model, gen.params), formatGenerationDateTime(gen.created_at)].filter(Boolean).join(" · ")}</small>
              </button>
              <button type="button" className={"pe-version-num" + (label === "Original" ? " original" : "")} aria-label={`${label} 선택`} aria-pressed={selected}
                disabled={!comparable(gen) || (!selected && picked.length === 2)}
                onClick={() => setPicked(ids => selected ? ids.filter(id => id !== gen.id) : [...ids, gen.id])}>{label}</button>
              {gen.parent_gen_id && <button className="pe-edit-ref" type="button" aria-label={`${label} 수정 되살리기`}
                disabled={!onRestore || (!hasState(gen) && (!base || !comparable(base)))} onClick={() => void restoreVersion(gen, base)}>Edit</button>}
            </div>
          );
        })}
        {failed ? <button type="button" onClick={reload}>기록 다시 불러오기</button>
          : history && versions.length === 1 && <p>수정하면 여기에 쌓입니다</p>}
      </div>
    </aside>
  );
}
