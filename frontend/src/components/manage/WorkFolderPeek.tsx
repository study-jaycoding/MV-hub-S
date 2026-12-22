import { useEffect, useId, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { api } from "../../api";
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
import type { Task, WorkViewProps } from "./types";
import { WorkReviewCount } from "./WorkTaskLabels";

const libraryStore = makeStore("ch.lib.");
const batchSize = 100;
type Authority = "local" | "team";
type Lookups = Record<Authority, string[]>;
type Cards = { key: string; byId: Map<string, Generation | "failed" | "missing"> };
const cardKey = (authority: Authority, id: string) => `${authority}:${id}`;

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
  const [cards, setCards] = useState<Cards | null>(null);
  const [attempt, retry] = useState(0);
  const { entries, privateCounts, key } = useMemo(() => {
    const privateCounts = new Map<string, number>();
    const entries = [];
    const lookups: Lookups = { local: [], team: [] };
    for (const cut of task.cuts || []) {
      const otherPrivate = !cut.shared && !!cut.creator_uid && cut.creator_uid !== myUid;
      const id = cutHasPreview(cut) && !otherPrivate ? cutLocalId(cut) : undefined;
      if (!id) {
        const label = otherPrivate || cut.metadata_only ? privateCutLabel(cut, myUid) : "생성물 카드 정보 없음";
        privateCounts.set(label, (privateCounts.get(label) || 0) + 1);
        continue;
      }
      const authority = cut.metadata_only || !cut.shared ? "local" : "team";
      lookups[authority].push(id);
      entries.push({ id, authority, localId: cutLocalId(cut) } as const);
    }
    return { entries, privateCounts, key: JSON.stringify(lookups) };
  }, [task.cuts, myUid]);

  useBackgroundEscape(() => {
    if (selected.size) setSelected(new Set());
    else onClose();
  });
  useModalFocus(dialogRef);

  useEffect(() => {
    const controller = new AbortController();
    const lookups: Lookups = JSON.parse(key);
    const requests = (["local", "team"] as const).flatMap(authority => {
      const ids = [...new Set(lookups[authority])];
      return Array.from({ length: Math.ceil(ids.length / batchSize) }, (_, i) => ({
        authority, ids: ids.slice(i * batchSize, (i + 1) * batchSize),
      }));
    });
    const load = async () => {
      const byId: Cards["byId"] = new Map();
      for (let i = 0; i < requests.length && !controller.signal.aborted; i += 3) {
        await Promise.all(requests.slice(i, i + 3).map(async ({ authority, ids }) => {
          try {
            const batch = await api.getGenerationsBatch(ids, undefined, { authority, signal: controller.signal });
            for (const id of ids) {
              const generation = batch.items[id];
              const visible = generation?.id === id && !generation.deleted
                && (authority === "team" ? generation.shared : generation.is_mine || generation.shared);
              byId.set(cardKey(authority, id), visible && generation.assets?.[0]?.file_path ? generation : "missing");
            }
          } catch {
            for (const id of ids) byId.set(cardKey(authority, id), "failed");
          }
        }));
      }
      if (!controller.signal.aborted) setCards({ key, byId });
    };
    void load();
    return () => controller.abort();
  }, [key, attempt]);

  const current = cards?.key === key ? cards.byId : null;
  const { generations, counts, disabledIds, failed } = useMemo(() => {
    const generations: Generation[] = [];
    const counts = new Map(privateCounts);
    const disabledIds = new Set<string>();
    let failed = 0;
    for (const { id, authority, localId } of entries) {
      const item = current?.get(cardKey(authority, id));
      if (!item) continue;
      if (typeof item === "string") {
        const label = item === "failed" ? "생성물 카드 조회 실패" : "생성물 카드 정보 없음";
        counts.set(label, (counts.get(label) || 0) + 1);
        if (item === "failed") failed++;
      } else {
        generations.push(item);
        if (localId && disabled.has(localId)) disabledIds.add(item.id);
      }
    }
    return { generations, counts, disabledIds, failed };
  }, [entries, current, disabled, privateCounts]);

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
              setCards(null);
              retry(value => value + 1);
            }}>{t("다시 시도")}</button>}
          </div>
        )}
        <ThumbnailGrid readOnly tab="my" myCreatorUid={myUid} showFolder
          layout={view?.layout ?? (libraryStore.get("layout", "grid") === "list" ? "list" : "grid")}
          scale={view?.scale ?? fallbackScale} fill={view?.fill ?? (libraryStore.get("fill", "1") !== "0")}
          masonry={view?.masonry ?? savedViews[savedViews.length - 1]?.masonry}
          groupByDate={view?.group ?? (libraryStore.get("groupByDate", "0") === "1")}
          loading={entries.length > 0 && !current} generations={generations} disabledIds={disabledIds}
          dimDeleted={false} selectedIds={selected} onSelectedChange={setSelected} onToggleSelect={(id) => {
            setSelected(previous => {
              const next = new Set(previous);
              if (next.has(id)) next.delete(id);
              else next.add(id);
              return next;
            });
          }} onPreview={setMedia} />
      </section>
      {media && <MediaPreview target={media} onClose={() => setMedia(null)} readOnly />}
    </>,
    document.body,
  );
}
