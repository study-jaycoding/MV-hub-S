import type { MouseEvent as ReactMouseEvent, Ref } from "react";
import { useT } from "../../lib/i18n";
import { MEDIA_FILTER_OPTIONS } from "../../lib/mediaTypes";
import { ASSET_COLOR_DOTS, ColorFilterDots } from "../common/ColorFilterDots";
import { TagFilterPanel } from "../common/TagFilterPanel";
import { ViewControls, type GraphCardShape } from "../common/ViewControls";
import { AssetSortMenu } from "./AssetSortMenu";
import type { AssetSortDir, AssetSortField, AssetTypeFilter } from "./assetsViewModel";

type LayoutMode = "grid" | "list";

export function AssetsCrumbBar({
  tagPanelOpen,
  allTags,
  activeTags,
  tagPanelRef,
  tagPanelPos,
  tagPanelSize,
  onTagHeadMouseDown,
  onClearTags,
  onSelectTag,
  onDeleteTag,
  sourceOnly,
  activeColors,
  typeFilter,
  onTypeFilterChange,
  fileCount,
  folderMode,
  canShowFolders = true,
  onFolderModeChange,
  graphMode = false,
  onGraphModeChange,
  onToggleColor,
  grayOn,
  onToggleGray,
  onToggleSourceOnly,
  tagFilterActive,
  onToggleTagPanel,
  commentOnly,
  hasAnyUnread,
  onToggleCommentOnly,
  fit,
  onToggleFit,
  scale,
  onScale,
  layout,
  groupByDate,
  onSelectLayout,
  onToggleGroupByDate,
  sortField,
  sortDir,
  sortFields,
  onSortField,
  onSortDir,
  masonry,
  onSetMasonry,
  graphLayout,
  onGraphLayout,
}: {
  tagPanelOpen: boolean;
  allTags: string[];
  activeTags: Set<string>;
  tagPanelRef: Ref<HTMLDivElement>;
  tagPanelPos: { x: number; y: number } | null;
  tagPanelSize?: { w: number; h: number } | null;
  onTagHeadMouseDown: (e: ReactMouseEvent, fallback?: { x: number; y: number }) => void;
  onClearTags: () => void;
  onSelectTag: (tag: string, additive: boolean) => void;
  onDeleteTag: (tag: string) => void;
  sourceOnly: boolean;
  activeColors: Set<string>;
  typeFilter: AssetTypeFilter;
  onTypeFilterChange: (value: AssetTypeFilter) => void;
  fileCount: number;
  folderMode?: boolean;
  canShowFolders?: boolean;
  onFolderModeChange?: (value: boolean) => void;
  graphMode?: boolean; // 어셋 [그래프] 보기(Jay 2026-11-25) — 켜져 있으면 [모음]·[전체] 대신 [그래프]가 눌린 상태
  onGraphModeChange?: (value: boolean) => void;
  onToggleColor: (hex: string) => void;
  grayOn: boolean;
  onToggleGray: () => void;
  onToggleSourceOnly: () => void;
  tagFilterActive: boolean;
  onToggleTagPanel: () => void;
  commentOnly: boolean;
  hasAnyUnread: boolean;
  onToggleCommentOnly: () => void;
  fit: "cover" | "contain";
  onToggleFit: () => void;
  scale: number;
  onScale: (value: number) => void;
  layout: LayoutMode;
  groupByDate: boolean;
  onSelectLayout: (layout: LayoutMode) => void;
  onToggleGroupByDate: () => void;
  sortField: AssetSortField;
  sortDir: AssetSortDir;
  sortFields?: { key: AssetSortField; label: string }[]; // 없으면 파일 기준(이름·날짜·유형)
  onSortField: (field: AssetSortField) => void;
  onSortDir: (dir: AssetSortDir) => void;
  masonry?: boolean; // 보기 창 Layout 의 Masonry — onSetMasonry 를 준 때만(파일 격자, Jay 2026-10-30)
  onSetMasonry?: (on: boolean) => void;
  graphLayout?: GraphCardShape; // 그래프 카드 모양(Jay 12-09) — 그래프일 때 보기 창 Layout = Square · Masonry · Wide
  onGraphLayout?: (shape: GraphCardShape) => void;
}) {
  const t = useT();
  // 미디어 타입 4점 슬라이더 — 메인 라이브러리 툴바(생성탭)와 동일 UI·동일 위치(좌측).
  // 사이드바 타입 필터와 한 상태(typeFilter)를 조작하므로 어느 쪽으로 바꿔도 함께 움직인다.
  const typeIndex = Math.max(
    0,
    MEDIA_FILTER_OPTIONS.findIndex((o) => o.v === (typeFilter ?? "all")),
  );
  return (
    <div className="assets-crumb">
      {tagPanelOpen && (
        <TagFilterPanel
          tags={allTags}
          activeTags={activeTags}
          panelRef={tagPanelRef}
          pos={tagPanelPos}
          size={tagPanelSize}
          onHeadMouseDown={onTagHeadMouseDown}
          onClear={onClearTags}
          onClose={onToggleTagPanel}
          onSelectTag={onSelectTag}
          onDeleteTag={onDeleteTag}
          deleteTitle="이 태그를 모든 파일에서 삭제"
          orderKey="ch.assets.tagOrder"
        />
      )}

      <div
        className="lib-hist-slider"
        data-type={typeFilter ?? "all"}
        title="미디어 타입 — 슬라이드로 전환"
      >
        <span className="lib-hist-label">
          {t(MEDIA_FILTER_OPTIONS[typeIndex].label)}
        </span>
        <div className="lib-hist-range">
          <div className="lib-hist-ticks">
            {MEDIA_FILTER_OPTIONS.map((o, i) => (
              <button
                key={o.v}
                type="button"
                className={"lib-hist-tick" + (i === typeIndex ? " on" : "")}
                title={t(o.label)}
                onClick={() => onTypeFilterChange(o.v === "all" ? null : o.v)}
              />
            ))}
          </div>
          <input
            type="range"
            min={0}
            max={MEDIA_FILTER_OPTIONS.length - 1}
            step={1}
            value={typeIndex}
            onChange={(e) => {
              const next = MEDIA_FILTER_OPTIONS[Number(e.target.value)].v;
              onTypeFilterChange(next === "all" ? null : next);
            }}
          />
        </div>
      </div>
      {/* 생성탭 툴바와 동일 — 슬라이더 옆에 '타입 · 건수' 표시 */}
      <span className="lib-count">
        {t(MEDIA_FILTER_OPTIONS[typeIndex].label)} · {fileCount}
        {t("건")}
      </span>

      {onFolderModeChange && <span className="lib-cut-seg" role="group" aria-label={t("폴더 묶음 보기")}>
        <button type="button" className={folderMode && !graphMode ? "on" : ""} aria-pressed={folderMode && !graphMode}
          disabled={!canShowFolders}
          title={t(canShowFolders ? "바로 아래 폴더마다 묶어 보기" : "현재 폴더는 파일을 한 장씩 표시합니다")}
          onClick={() => onFolderModeChange(true)}>{t("모음")}</button>
        <button type="button" className={folderMode || graphMode ? "" : "on"} aria-pressed={!folderMode && !graphMode}
          title={t("하위 폴더의 파일까지 한 장씩 보기")} onClick={() => onFolderModeChange(false)}>{t("전체")}</button>
        {onGraphModeChange && <button type="button" className={graphMode ? "on" : ""} aria-pressed={graphMode}
          title={t("보이는 카드를 키워드·태그로 이은 그래프로 보기")} onClick={() => onGraphModeChange(true)}>{t("그래프")}</button>}
      </span>}

      <div className="assets-tools">
        <div className="assets-filters">
          <ColorFilterDots
            colorDots={ASSET_COLOR_DOTS}
            activeColors={activeColors}
            onToggleColor={onToggleColor}
            grayOn={grayOn}
            onToggleGray={onToggleGray}
          />
          <button
            className={"af-btn" + (sourceOnly ? " on" : "")}
            title="소스로 등록된 것만 보기"
            onClick={onToggleSourceOnly}
          >
            S
          </button>
          <button
            className={"af-btn" + (tagFilterActive ? " on" : "")}
            title="등록된 태그 보기/선택/삭제 (T 다시 누르면 닫힘+필터 해제)"
            onClick={onToggleTagPanel}
          >
            T
          </button>
          <button
            className={
              "af-btn af-c" +
              (commentOnly ? " on" : "") +
              (hasAnyUnread && !commentOnly ? " alert" : "")
            }
            title={
              hasAnyUnread
                ? "새 코멘트가 있는 파일만 보기 (미확인 코멘트 있음)"
                : "새 코멘트가 있는 파일만 보기"
            }
            onClick={onToggleCommentOnly}
          >
            C
          </button>
          {/* 보기·정렬 단추 창 — S·T·C 묶음 끝에 [세로선 + 보기][정렬](둘 다 상자 없는 아이콘, Jay 2026-10-30). 보기 창은 워크스페이스와 같은 부품
              (Layout = Square · Masonry · List — 폴더 카드 보기에는 Masonry 가 없다) */}
          <ViewControls
            fitContain={fit === "contain"}
            onToggleFit={onToggleFit}
            scale={scale}
            onScale={onScale}
            scaleMin={0.7}
            scaleMax={1.7}
            sizeTitle="크기"
            layout={layout}
            groupByDate={groupByDate}
            onSelectLayout={onSelectLayout}
            onToggleGroupByDate={onToggleGroupByDate}
            viewMenu
            masonry={masonry}
            onSetMasonry={graphMode ? undefined : onSetMasonry}
            graphLayout={graphLayout}
            onGraphLayout={graphMode ? onGraphLayout : undefined}
            t={t}
          />
          <AssetSortMenu
            field={sortField}
            dir={sortDir}
            fields={sortFields}
            onField={onSortField}
            onDir={onSortDir}
            viewStyle
          />
        </div>
      </div>
    </div>
  );
}
