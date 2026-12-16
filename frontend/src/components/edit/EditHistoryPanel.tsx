import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { api } from "../../api";
import { isOperationContextCurrent } from "../../app/operationContext";
import { EDIT_STATE_FEATURE, hubHasFeature } from "../../lib/hubFeatures";
import { useT } from "../../lib/i18n";
import type { SavedEditState } from "../../shared/contracts/editState";
import { APP_EVENTS } from "../../lib/appEvents";
import { generationStatusLabelFor } from "../../lib/generationDisplay";
import { durationSec } from "../../lib/cutSummary";
import { measureVideoSeconds } from "../../lib/videoDuration";
import { thumbOf } from "../../lib/media";
import { useCustomEvent } from "../../lib/useCustomEvent";
import type { OperationContext } from "../../shared/contracts/generation";
import type { EditHistory, Generation } from "../../types";
import { AssetSortMenu } from "../assets/AssetSortMenu";
import { CompareIcon } from "../common/ViewIcons";
import { GenerationPending } from "../generation/GenerationPending";

type Version = EditHistory["versions"][number];
type Order = "date" | "branch";
const SUBMITTING_ID = "@submitting";
const pending = (v: Version) => v.status === "pending" || v.status === "running";
const comparable = (v: Version) => v.status === "done" && !!v.assets[0]?.file_path && v.assets[0].type !== "audio";

// 요청에 길이가 없는 영상은 보이는 카드만 잰다. 지금 연 영상은 수정 창이 읽은 길이를 쓴다.
function VideoDuration({ gen, sourceDuration }: { gen: Version; sourceDuration?: number }) {
  const ref = useRef<HTMLSpanElement>(null);
  const [measured, setMeasured] = useState<number | null>(null);
  const seconds = sourceDuration || durationSec(gen) || measured;
  const path = gen.assets[0].file_path;
  useEffect(() => {
    if (seconds || sourceDuration !== undefined || !path?.startsWith("/") || path.startsWith("//") ||
        !ref.current || typeof IntersectionObserver === "undefined") return;
    let active = true;
    const observer = new IntersectionObserver(entries => {
      if (!active || !entries.some(entry => entry.isIntersecting)) return;
      observer.disconnect();
      void measureVideoSeconds(path).then(value => { if (active) setMeasured(value); });
    });
    observer.observe(ref.current);
    return () => { active = false; observer.disconnect(); };
  }, [path, seconds, sourceDuration]);
  return <span className="pe-version-duration" ref={ref}>{seconds ? `${Number(seconds.toFixed(1))}s` : null}</span>;
}

// 응답의 생성 순서로 이름표를 먼저 고정한다. 숨김·잘림·순환이 있어도 같은 판을 두 번 그리지 않는다.
function ordered(versions: Version[], field: Order, dir: "asc" | "desc", latestId?: string) {
  const list = versions.map((gen) => ({ gen, depth: 0 }));
  if (dir === "desc") list.reverse();
  if (field === "date") return list;
  // 분기에서는 내림차순이어도 지금 보낸 판을 부모의 마지막 자리에 두고 완료 후에도 유지한다.
  if (dir === "desc" && latestId && list[0]?.gen.id === latestId) list.push(list.shift()!);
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

export function EditHistoryPanel({ source, refresh, context, restoredId, submitting, queuedId, sourceDuration, onCompare, onOpen, onRestore, onCurrentLabel, onSourceCheck }: {
  source: Generation;
  refresh: number;
  submitting?: boolean;
  queuedId?: string;
  sourceDuration?: number;
  context: OperationContext;
  restoredId?: string; // 지금 연 부모 위에 되살린 수정판
  onCompare?: (gens: Generation[]) => void;
  onOpen?: (gen: Generation) => void; // 카드 누름 = 그 판을 고친다(없으면 누를 수 없음)
  onRestore?: (version: Generation, base: Generation, state?: SavedEditState) => void; // Edit — base = 그 수정을 한 판
  onSourceCheck?: (check: { id: string; sharedOnly: boolean } | null) => void;
  onCurrentLabel?: (label: string) => void; // 창 위 'vN 고치는 중'
}) {
  const t = useT();
  const [restoreError, setRestoreError] = useState("");
  const restoreTicket = useRef(0);
  const restoreHandler = useRef(onRestore);
  restoreHandler.current = onRestore;
  useEffect(() => () => { restoreTicket.current++; }, [context, source.id]);
  const [history, setHistory] = useState<EditHistory | null>(null);
  const checkedSource = useRef<{ id: string; context: OperationContext; confirmed: boolean }>();
  const [failed, setFailed] = useState(false);
  const [tick, setTick] = useState(0);
  const [field, setField] = useState<Order>("date");
  const [dir, setDir] = useState<"asc" | "desc">("asc");
  const [picked, setPicked] = useState<string[]>([]);
  const reload = () => setTick(n => n + 1);
  const editingId = history?.focus_id ?? source.id;
  const listed = history?.versions ?? [source];
  // 업로드 중에는 임시 칸, 접수 뒤에는 서버 id로 진행 알림을 받는다. 기록에 나타난 뒤에는 서버 판만 쓴다.
  const [unlisted, setUnlisted] = useState<string[]>([]);
  useLayoutEffect(() => {
    if (queuedId) setUnlisted(ids => ids.includes(queuedId) ? ids : [...ids, queuedId]);
  }, [queuedId]);
  const waitingIds = unlisted.filter(id => !listed.some(v => v.id === id));
  if (submitting) waitingIds.push(SUBMITTING_ID);
  const versions: Version[] = history?.local_source === false ? listed : [
    ...listed, ...waitingIds.map(id => ({
      ...source, id, parent_gen_id: editingId, job_id: null, status: "pending" as const,
      error: null, execution_phase: null, assets: [], has_edit_state: false,
    })),
  ];
  const pendingCard = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (submitting) pendingCard.current?.scrollIntoView?.({ block: "nearest" });
  }, [submitting]);
  useCustomEvent(APP_EVENTS.editHistoryChanged, event => {
    const id = (event as CustomEvent<string>).detail;
    if (!id || versions.some(g => g.id === id || g.job_id === id)) reload();
  });
  useEffect(() => {
    let active = true;
    async function load() {
      if (!isOperationContextCurrent(context)) return;
      if (checkedSource.current?.id !== source.id || checkedSource.current.context !== context) {
        checkedSource.current = { id: source.id, context, confirmed: false };
        onSourceCheck?.(null);
      }
      try {
        const data = await api.editHistory(source.id);
        if (!active || !isOperationContextCurrent(context)) return;
        // 요청한 원본으로 묶는다. 팀 서버가 돌려주는 focus_id는 서버 쪽 ID일 수 있다.
        checkedSource.current.confirmed = true;
        onSourceCheck?.({ id: source.id, sharedOnly: data.local_source === false });
        setHistory(data);
        setUnlisted(ids => data.local_source && !data.truncated
          ? ids.filter(id => !data.versions.some(v => v.id === id)) : []);
        setPicked(ids => ids.filter(id => data.versions.some(v => v.id === id && comparable(v))));
        setFailed(false);
      } catch {
        if (active && isOperationContextCurrent(context)) {
          if (!checkedSource.current.confirmed) onSourceCheck?.({ id: source.id, sharedOnly: false });
          setFailed(true);
        }
      }
    }
    void load();
    return () => { active = false; };
  }, [source.id, context, refresh, tick, onSourceCheck]);
  const waiting = versions.some(pending);
  useEffect(() => {
    if (!waiting) return;
    const timer = window.setTimeout(reload, 30000);
    return () => window.clearTimeout(timer);
  }, [waiting, tick, refresh]);
  const labels = versionLabels(versions);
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
  const byId = new Map(versions.map(v => [v.id, v])); // 카드마다 부모를 전체에서 찾지 않게(묶음 리뷰 R11 — 200판이면 4만 번)
  return (
    <aside className="pe-history" aria-label="수정 기록">
      <div className="pe-history-head">
        <AssetSortMenu<Order> field={field} dir={dir} onDir={setDir} onField={setField}
          fields={[{ key: "date", label: "날짜" }, { key: "branch", label: "분기" }]} />
        <button type="button" className="cmp-open-btn" disabled={selected.length !== 2 || !onCompare}
          onClick={() => onCompare?.(selected)}><CompareIcon />{t("비교")}{selected.length === 2 && " 2"}</button>
      </div>
      <div className="pe-history-list">
        {restoreError && <p role="alert">{restoreError}</p>}
        {!failed && history?.local_source === false && <p>{t("이 PC에 원본이 없어 새 수정은 기록에 연결되지 않으며 수정 상태를 저장하지 않습니다")}</p>}
        {history?.truncated && <p>현재 판을 포함해 최대 200개까지 표시합니다</p>}
        {ordered(versions, field, dir, submitting ? SUBMITTING_ID : queuedId).map(({ gen, depth }) => {
          const label = labels.get(gen.id)!;
          const selected = picked.includes(gen.id);
          const base = gen.parent_gen_id ? byId.get(gen.parent_gen_id) : undefined;
          const thumb = thumbOf(gen, 512);
          // 접수 준비·대기도 같은 '생성 중' 칸이다. 제출 확인·차단 등의 안내는 그대로 둔다.
          const preparing = ["preparing", "pending", "claimed", "submitting"].includes(gen.execution_phase ?? "");
          return (
            <div key={gen.id} ref={gen.id === SUBMITTING_ID ? pendingCard : undefined}
              className={depth ? "pe-version branch" : "pe-version"} style={{ marginLeft: Math.min(depth, 6) * 12 }}>
              {/* 카드 = 그 판을 고친다, 이름표 = 비교용 고르기, Edit = 그 수정 되살리기(Jay 12-15 시안 v8) */}
              <button type="button" className="pe-version-pick" aria-label={`${label} 고치기`} aria-current={gen.id === editingId || undefined}
                disabled={!comparable(gen) || !onOpen}
                onClick={() => { restoreTicket.current++; if (gen.id !== editingId) onOpen?.(gen); }}>
                <span className={"pe-version-thumb" + (gen.id === editingId ? " open" : "")}>
                  {gen.status === "done" && thumb ? <img src={thumb} alt="" loading="lazy" />
                    : <span className={`thumb-placeholder status-${gen.status}`}>{pending(gen) ? <GenerationPending gen={preparing ? { ...gen, execution_phase: null } : gen} />
                      : generationStatusLabelFor(gen.status, gen.error, gen.execution_phase)}</span>}
                  {gen.status === "done" && gen.assets[0]?.type === "video" &&
                    <VideoDuration key={gen.assets[0].file_path} gen={gen} sourceDuration={gen.id === editingId ? sourceDuration : undefined} />}
                </span>
              </button>
              <button type="button" className={"pe-version-num" + (label === "Original" ? " original" : "")} aria-label={`${label} 선택`} aria-pressed={selected}
                disabled={!comparable(gen) || (!selected && picked.length === 2)}
                onClick={() => setPicked(ids => selected ? ids.filter(id => id !== gen.id) : [...ids, gen.id])}>{label}</button>
              {gen.parent_gen_id && !pending(gen) && <button className="pe-edit-ref" type="button" aria-pressed={restoredId === gen.id} aria-label={`${label} 수정 되살리기`}
                disabled={!onRestore || (!hasState(gen) && (!base || !comparable(base)))} onClick={() => void restoreVersion(gen, base)}>Edit</button>}
            </div>
          );
        })}
        {failed && <button type="button" onClick={reload}>기록 다시 불러오기</button>}
      </div>
    </aside>
  );
}
