import { useEffect, useId, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { api } from "../../api";
import { isHttpStatus } from "../../lib/http";
import { useT } from "../../lib/i18n";
import { useModalFocus } from "../../lib/keyGate";
import { PLACE_VIEWS_KEY, parsePlaceViews, placeViewKey } from "../../lib/placeViews";
import { makeStore } from "../../lib/storage";
import { useBackgroundEscape } from "../../lib/useEscapeClose";
import type { Generation, PreviewTarget } from "../../types";
import { FolderIcon } from "../FolderIcon";
import { MediaPreview } from "../MediaPreview";
import { ThumbnailGrid } from "../ThumbnailGrid";
import { CloseIcon } from "../common/ViewIcons";
import { cutHasPreview, cutLocalId, privateCutLabel } from "./taskPreviews";
import type { Cut, Task, WorkViewProps } from "./types";
import { WorkReviewCount } from "./WorkTaskLabels";

const libraryStore = makeStore("ch.lib.");
const batchSize = 100;
type Authority = "local" | "team";
type Lookup = { cut: Cut; id: string; authority: Authority; version: string };
type Entry = { cut: Cut; lookup?: Lookup; waitingForLocal?: boolean; unavailable?: string };
type Card = { lookup: Lookup; generation?: Generation; issue?: "missing" | "failed"; retry?: boolean };

function keepsCard(entry: Entry | undefined, previous: Lookup): boolean {
  if (!entry || (entry.cut.creator_uid ?? null) !== (previous.cut.creator_uid ?? null)
    || (entry.cut.job_id ?? null) !== (previous.cut.job_id ?? null)) return false;
  if (entry.lookup) return entry.lookup.id === previous.id && entry.lookup.authority === previous.authority;
  // 확인 중인 내 컷에만 앞서 확인한 로컬 카드를 남긴다.
  return !!entry.waitingForLocal && previous.authority === "local"
    && (!!entry.cut.job_id || !entry.cut.local_gen_id || entry.cut.local_gen_id === previous.id);
}

export function WorkFolderPeek({ task, heading, disabled, myUid, onClose }: {
  task: Pick<Task, "name" | "project_name" | "sequence" | "folder_path" | "cuts" | "gen_count">
    & Partial<Pick<Task, "project_id">>;
  heading?: string;
  disabled: WorkViewProps["disabled"];
  myUid?: string | null;
  onClose: () => void;
}) {
  const t = useT();
  const titleId = useId();
  const dialogRef = useRef<HTMLElement>(null);
  const [media, setMedia] = useState<PreviewTarget | null>(null);
  const [selected, setSelected] = useState(new Set<string>());
  const [cards, setCards] = useState(() => new Map<string, Card>());
  const pending = useRef(new Map<string, Lookup>());
  const controllerRef = useRef<AbortController | null>(null);
  const entries = useMemo(() => new Map((task.cuts ?? []).map((cut): [string, Entry] => {
    const otherPrivate = !cut.shared && !!cut.creator_uid && cut.creator_uid !== myUid;
    const id = cutHasPreview(cut) && !otherPrivate ? cutLocalId(cut) : undefined;
    if (!id) {
      return [cut.id, {
        cut, unavailable: otherPrivate || cut.metadata_only ? privateCutLabel(cut, myUid) : "생성물 카드 정보 없음",
        waitingForLocal: !!myUid && cut.creator_uid === myUid
          && !!cut.metadata_only && !cut.shared && cut.preview_state === "pending",
      }];
    }
    const authority = cut.metadata_only || !cut.shared ? "local" : "team";
    const version = JSON.stringify([cut.status, !!cut.shared, !!cut.is_final, !!cut.is_held,
      cut.comment_count ?? 0, cut.comment_unread ?? 0]);
    return [cut.id, { cut, lookup: { cut, id, authority, version } }];
  })), [task.cuts, myUid]);
  const entriesRef = useRef(entries);
  entriesRef.current = entries;

  useBackgroundEscape(() => {
    if (selected.size) setSelected(new Set());
    else onClose();
  });
  useModalFocus(dialogRef);

  useEffect(() => {
    const controller = new AbortController();
    controllerRef.current = controller;
    const active = pending.current;
    return () => {
      controller.abort();
      active.clear();
    };
  }, []);

  useEffect(() => {
    const signal = controllerRef.current?.signal;
    if (!signal || signal.aborted) return;
    const active = pending.current;
    for (const [id, lookup] of active) {
      if (!keepsCard(entries.get(id), lookup)) active.delete(id);
    }
    if ([...cards].some(([id, card]) => !keepsCard(entries.get(id), card.lookup))) {
      setCards(previous => new Map([...previous].filter(([id, card]) => keepsCard(entries.get(id), card.lookup))));
    }
    const wanted = { local: [] as Lookup[], team: [] as Lookup[] };
    for (const [id, entry] of entries) {
      const lookup = entry.lookup;
      if (!lookup || active.has(id)) continue;
      const card = cards.get(id);
      if (card && keepsCard(entry, card.lookup) && card.lookup.version === lookup.version && !card.retry) continue;
      active.set(id, lookup);
      wanted[lookup.authority].push(lookup);
    }
    const requests = (["local", "team"] as const).flatMap(authority => {
      const lookups = wanted[authority];
      return Array.from({ length: Math.ceil(lookups.length / batchSize) }, (_, i) => ({
        authority, lookups: lookups.slice(i * batchSize, (i + 1) * batchSize),
      }));
    });
    const load = async () => {
      for (let i = 0; i < requests.length && !signal.aborted; i += 3) {
        const settled = await Promise.all(requests.slice(i, i + 3).map(async ({ authority, lookups }) => {
          const requested = lookups.filter(lookup => active.get(lookup.cut.id) === lookup);
          if (!requested.length) return [];
          const batch = await api.getGenerationsBatch(requested.map(lookup => lookup.id), undefined, { authority, signal })
            .catch(error => isHttpStatus(error, 401, 403) ? "denied" as const : null);
          return requested.map((lookup): Card => {
            const generation = batch === "denied" ? undefined : batch?.items[lookup.id];
            const visible = generation?.id === lookup.id && !generation.deleted
              && (authority === "team" ? generation.shared : generation.is_mine);
            return visible && generation.assets?.[0]?.file_path
              ? { lookup, generation } : { lookup, issue: batch ? "missing" : "failed" };
          });
        }));
        const updates = settled.flat().filter(({ lookup }) => {
          if (signal.aborted || active.get(lookup.cut.id) !== lookup) return false;
          active.delete(lookup.cut.id);
          return keepsCard(entriesRef.current.get(lookup.cut.id), lookup);
        });
        if (updates.length && !signal.aborted) setCards(previous => {
          const next = new Map(previous);
          for (const card of updates) {
            const id = card.lookup.cut.id;
            const entry = entriesRef.current.get(id);
            if (!keepsCard(entry, card.lookup)) continue;
            const existing = next.get(id);
            next.set(id, card.issue === "failed" && existing && keepsCard(entry, existing.lookup)
              ? { ...card, generation: existing.generation } : card);
          }
          return next;
        });
      }
    };
    void load();
  }, [cards, entries]);

  const { generations, counts, disabledIds, visibleIds, failed, loading } = useMemo(() => {
    const generations: Generation[] = [];
    const counts = new Map<string, number>();
    const disabledIds = new Set<string>();
    const visibleIds = new Set<string>();
    let failed = 0;
    let loading = false;
    for (const [id, entry] of entries) {
      const saved = cards.get(id);
      const card = saved && keepsCard(entry, saved.lookup) ? saved : undefined;
      const generation = card?.generation;
      if (generation) {
        generations.push(generation);
        visibleIds.add(generation.id);
        if (disabled.has(generation.id)) disabledIds.add(generation.id);
      }
      if (!card && entry.lookup) loading = true;
      else if (card?.issue || (!entry.lookup && !generation)) {
        const label = card?.issue === "failed" ? "생성물 카드 조회 실패"
          : entry.unavailable ?? "생성물 카드 정보 없음";
        counts.set(label, (counts.get(label) || 0) + 1);
        if (card?.issue === "failed") failed++;
      }
    }
    return { generations, counts, disabledIds, visibleIds, failed, loading };
  }, [cards, entries, disabled]);
  const mediaAllowed = !media || (media.items ?? [media]).every(item => !item.genId || visibleIds.has(item.genId));
  useEffect(() => {
    setSelected(previous => {
      const next = new Set([...previous].filter(id => visibleIds.has(id)));
      return next.size === previous.size ? previous : next;
    });
    if (!mediaAllowed) setMedia(null);
  }, [visibleIds, mediaAllowed]);

  const views = parsePlaceViews(libraryStore.loadJSON(PLACE_VIEWS_KEY));
  const savedViews = Object.values(views);
  const place = { project_id: task.project_id, folder_path: task.folder_path ?? undefined };
  const view = views[placeViewKey({ ...place, tab: "my" })] ?? views[placeViewKey({ ...place, tab: "team" })];
  const storedScale = Number(libraryStore.get("scale", "1"));
  const fallbackScale = Number.isFinite(storedScale) && storedScale > 0 ? Math.min(1.7, Math.max(0.7, storedScale)) : 1;
  const sequence = task.sequence || (task.folder_path ? task.name : "");
  return createPortal(
    <>
      <div className="folder-peek-catcher" onMouseDown={(event) => {
        event.preventDefault();
        onClose();
      }} />
      <section ref={dialogRef} className="folder-peek work-folder-peek" role="dialog" aria-modal="true"
        aria-labelledby={titleId} tabIndex={-1}>
        <header className="folder-peek-hd">
          <FolderIcon width={15} height={13} tone="blue" />
          <span id={titleId} className="work-folder-title">
            {heading ?? [task.project_name, task.name].filter(Boolean).join(" / ")}
            {!heading && sequence && <> / <b>{sequence}</b></>}
          </span>
          <WorkReviewCount task={task} />
          <button type="button" className="folder-peek-x" onClick={onClose} title={t("닫기 (Esc)")} aria-label={t("닫기")}>
            <CloseIcon size={16} />
          </button>
        </header>
        {counts.size > 0 && (
          <div className="work-folder-unavailable" role="status">
            {[...counts].map(([label, count]) => (
              <span key={label}>{t("{label} {count}개").replace("{label}", t(label)).replace("{count}", String(count))}</span>
            ))}
            {failed > 0 && <button type="button" className="settings-action" onClick={() => {
              setCards(previous => new Map([...previous].map(([id, card]) =>
                [id, card.issue === "failed" ? { ...card, retry: true } : card])));
            }}>{t("다시 시도")}</button>}
          </div>
        )}
        {/* 보일 카드가 없고 사유가 위에 있으면 격자의 '항목이 없습니다'를 겹쳐 말하지 않는다 */}
        {(generations.length > 0 || !counts.size || loading) && <ThumbnailGrid readOnly tab="my" myCreatorUid={myUid} showFolder
          layout={view?.layout ?? (libraryStore.get("layout", "grid") === "list" ? "list" : "grid")}
          scale={view?.scale ?? fallbackScale} fill={view?.fill ?? (libraryStore.get("fill", "1") !== "0")}
          masonry={view?.masonry ?? savedViews[savedViews.length - 1]?.masonry}
          groupByDate={view?.group ?? (libraryStore.get("groupByDate", "0") === "1")}
          loading={loading} generations={generations} disabledIds={disabledIds}
          dimDeleted={false} selectedIds={selected} onSelectedChange={setSelected} onToggleSelect={(id) => {
            setSelected(previous => {
              const next = new Set(previous);
              if (next.has(id)) next.delete(id);
              else next.add(id);
              return next;
            });
          }} onPreview={setMedia} />}
      </section>
      {media && mediaAllowed && <MediaPreview target={media} onClose={() => setMedia(null)} readOnly />}
    </>,
    document.body,
  );
}
