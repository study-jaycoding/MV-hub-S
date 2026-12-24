// 라이브러리 툴바 (힉스필드식): History(미디어 타입 필터) + 필터 토글 +
// 썸네일 크기 조절 슬라이더 + List/Grid 레이아웃 토글.
import { dropFocusAfterPress } from "../lib/keyGate";
import { useEscapeClose } from "../lib/useEscapeClose";
import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useT } from "../lib/i18n";
import { REVIEW_FILTERS, type ReviewFilter } from "../lib/generationReview";
import resolveLogo from "../assets/davinci-resolve.png";
import type { MediaFilter } from "../lib/mediaTypes";
import { MEDIA_FILTER_OPTIONS } from "../lib/mediaTypes";
import { makeStore } from "../lib/storage";
import { useFloatingPanel } from "../lib/useFloatingPanel";
import { ColorFilterDots } from "./common/ColorFilterDots";
import { HostConfirm } from "./common/HostConfirm";
import { LibraryWorkspaceFilter, type WorkspaceFilterProps } from "./common/LibraryWorkspaceFilter";
import { SidebarEdgeToggle } from "./common/SidebarEdgeToggle";
import { TagFilterPanel } from "./common/TagFilterPanel";
import { ViewControls, type GraphCardShape } from "./common/ViewControls";

const LIB_LS = makeStore("ch.lib.");

interface Props {
  // 목록 전환 단추는 탭 줄 맨 앞(SceneBar listView, Jay 12-02) · scale = 목록을 볼 때 보기 창 Card size 가 움직이는 목록 카드 크기(Jay 12-03)
  // sizeOff = 목록이 리스트 보기 — Card size 를 보이되 막는다(Jay 12-03)
  canvasView?: { list: boolean; away: boolean; count: number; scale: number; onScale: (v: number) => void; sizeOff?: boolean };
  // 캔버스 안의 보기 창 Layout · Card size — 생성·레퍼런스 카드 모양과 크기(모든 캔버스 같이, Jay 12-10). 목록을 볼 때는 canvasView 가 앞선다
  canvasCards?: { shape: GraphCardShape; onShape: (shape: GraphCardShape) => void; scale: number; onScale: (v: number) => void };
  typeFilter: MediaFilter;
  onTypeFilter: (t: MediaFilter) => void;
  scale: number;
  onScale: (v: number) => void;
  fill: boolean;
  onToggleFill: () => void;
  masonry?: boolean; // 카드 Layout — onSetMasonry 를 준 툴바만 전체 보기 단추 우클릭에 메뉴(캔버스 보드 툴바는 주지 않는다)
  onSetMasonry?: (on: boolean) => void;
  layout: "grid" | "list";
  onLayout: (l: "grid" | "list") => void;
  groupByDate: boolean; // 그리드 날짜별 구분 모드
  onToggleGroupByDate: () => void;
  filtersOpen: boolean;
  onToggleFilters: () => void;
  count: number;
  countMore?: boolean; // 로드된 수 뒤에 '+'(다음 페이지 더 있음)
  // 폴더 묶음 보기(공유 & 리뷰 탭에서 폴더를 골랐고, 묶어 보일 수 있는 조회일 때만 준다) — [모음 | 전체] 전환.
  //  summary 는 지금 묶어 보이는 중일 때만: 건수 자리가 '컷 N · M건' 으로 바뀐다(M = 고른 폴더 아래 전부).
  folderCards?: {
    on: boolean;
    onChange: (on: boolean) => void;
    // top = 프로젝트 맨 위(에피소드 단계) → '에피소드 N · M건'. note = 덧붙일 말(걸러 보는 중의 '거르는 중…'·'최근 N건 기준' — 이미 번역된 글)
    summary?: { folders: number; items: number; top?: boolean; note?: string };
    pending?: { top: boolean }; // 묶음 답을 기다리는 중 — 낱장 숫자 대신 '컷 · 불러오는 중…'
  };
  loading: boolean;
  failedCount: number; // 실패 항목 수 — 필터 창의 Activity(워크스페이스 필터가 있는 툴바) · 없으면 >0 일 때 빨간 '실패 정리' 단추
  onClearFailed: () => void; // 정리 실행 — 묻는 것은 이 툴바의 앱 확인 창(HostConfirm)
  hideFailed?: boolean; // 필터 창 Hide failed — 실패·차단 카드를 격자에서 숨긴다
  onToggleHideFailed?: () => void;
  // 워크스페이스로 걸러 보기 — 회색 dot 왼쪽에 [칩][버튼]. **주지 않으면 안 그린다**:
  //  구성 보드 툴바는 워크스페이스 조건이 배선돼 있지 않아(App.tsx 의 보드 배선) 눌러도 무동작이다.
  workspaceFilter?: WorkspaceFilterProps;
  // 에셋 파트와 동일한 인스턴트 필터(컬러 dot · S · T)
  colorDots: { k: string; hex: string }[];
  colorFilter: Set<string>;
  onToggleColor: (hex: string) => void;
  sharedOnly: boolean;
  onToggleShared: () => void;
  reviewFilter?: ReviewFilter;
  onReviewFilter?: (filter: ReviewFilter) => void;
  commentOnly: boolean; // C 필터: 미확인 코멘트만 보기
  onToggleComment: () => void;
  finalOnly?: boolean; // 골드 필터: 최종(골드)만 보기
  onToggleFinal?: () => void;
  grayOn?: boolean; // 회색 필터: 비활성(회색) 카드 숨기기(다른 dot 과 반대 — 그 카드들만 제외)
  onToggleGray?: () => void;
  hasUnread: boolean; // 미확인 코멘트 존재 → C 자동 알림(호박색)
  tags: string[];
  tagFilter: Set<string>;
  onSelectTag: (t: string, additive: boolean) => void; // 클릭=단일, Shift/Ctrl=다중(에셋과 동일)
  onDeleteTag: (t: string) => void; // ✕ 전역 삭제
  onClearTags: () => void; // 필터 해제
  tagPanelOpen: boolean;
  onToggleTagPanel: () => void;
  // 구성탭(보드) 전용: 크기 슬라이더가 보드 줌을 직접 제어(주면 슬라이더는 scale 대신 이 값을 씀).
  // 휠로 확대/축소하면 zoomValue 가 갱신돼 슬라이더가 따라 움직인다. 별도 숫자 표시는 없음.
  zoomValue?: number; // 현재 보드 줌(0.3~2.5)
  onZoomValue?: (v: number) => void; // 슬라이더 드래그 → 보드 줌 설정
  sceneCanvas?: boolean; // 씬 캔버스가 떠 있다 — 크기 슬라이더 자리를 비운다(캔버스 줌은 네비게이터 위 막대, Jay 2026-10-30)
  // 그래프 보드(히스토리/구성) 모드 — 의미 없는 컨트롤(리스트/그리드 토글 등)을 숨긴다.
  boardMode?: boolean;
  // 보드 모드라도 필터 사이드바 손잡이를 보인다 — 캔버스는 폴더 사이드바가 있어 열고닫아야 함.
  // 미지정이면 !boardMode(라이브러리만 표시)를 따른다. 사이드바 옆이 아닌 떠 있는 창의 도구 줄은 false.
  showFilterToggle?: boolean;
}

export function LibraryToolbar({
  canvasView,
  canvasCards,
  typeFilter,
  onTypeFilter,
  scale,
  onScale,
  fill,
  onToggleFill,
  masonry,
  onSetMasonry,
  layout,
  onLayout,
  groupByDate,
  onToggleGroupByDate,
  filtersOpen,
  onToggleFilters,
  count,
  countMore,
  folderCards,
  loading,
  failedCount,
  onClearFailed,
  hideFailed = false,
  onToggleHideFailed,
  workspaceFilter,
  colorDots,
  colorFilter,
  onToggleColor,
  sharedOnly,
  onToggleShared,
  reviewFilter = "shared",
  onReviewFilter,
  commentOnly,
  onToggleComment,
  finalOnly = false,
  onToggleFinal,
  grayOn = false,
  onToggleGray,
  hasUnread,
  tags,
  tagFilter,
  onSelectTag,
  onDeleteTag,
  onClearTags,
  tagPanelOpen,
  onToggleTagPanel,
  zoomValue,
  onZoomValue,
  sceneCanvas = false,
  boardMode = false,
  showFilterToggle,
}: Props) {
  const t = useT();
  const [confirmClear, setConfirmClear] = useState(false); // 실패·차단 정리 확인 창
  const [reviewMenuOpen, setReviewMenuOpen] = useState(false);
  const reviewMenuRef = useRef<HTMLDivElement>(null);
  useEscapeClose(() => setReviewMenuOpen(false), reviewMenuOpen, true, true); // 메뉴만 닫는다 — 뒤의 선택·폴더 창은 그대로
  useEffect(() => {
    if (!reviewMenuOpen) return;
    const closeOutside = (event: PointerEvent) => {
      if (!reviewMenuRef.current?.contains(event.target as Node)) setReviewMenuOpen(false);
    };
    document.addEventListener("pointerdown", closeOutside);
    return () => document.removeEventListener("pointerdown", closeOutside);
  }, [reviewMenuOpen]);
  const reviewLabels = {
    shared: t("공유만 보기"),
    held: t("보류만 보기"),
    resolve: t("다빈치 타임라인에 쓴 것만 보기"),
  };
  const resolveTitle = sharedOnly ? t("다빈치 타임라인에 쓴 것만 보기 켜짐") : t("다빈치 타임라인에 쓴 것만 보기 꺼짐");
  const resolveIcon = <span className="lib-review-icon"><img src={resolveLogo} alt="" /></span>;
  const typeLabel = MEDIA_FILTER_OPTIONS.find((o) => o.v === typeFilter)?.label ?? "전체";
  const typeIndex = Math.max(0, MEDIA_FILTER_OPTIONS.findIndex((o) => o.v === typeFilter));

  // 태그 패널 — 에셋 파트와 동일: 플로팅(헤더 드래그 이동) + CSS resize + 위치·크기 영속.
  const {
    pos: tagPos,
    size: tagSize,
    panelRef: tagPanelRef,
    onHeadMouseDown: onTagHeadDown,
  } = useFloatingPanel(LIB_LS, "tagPos", "tagSize", tagPanelOpen);
  // 태그 패널은 body 에 그린다(아래 createPortal) — 폴더 창(.folder-peek, z 151)·'생성 결과' 창 안에 두면 그 창의 쌓임 맥락에 갇혀,
  //  창 밖에 뜨는 코멘트 패널 앞으로 올릴 수 없다(조작 점검 7회 R14). 좌표·크기·앞세우기는 그대로다(position: fixed — 어디에 그리든 같다).
  //  밖으로 나간 패널이 **어느 툴바의 것인가**는 data-float-of ↔ data-float-owner 로 적는다 — '어디 안에 있나'를 DOM 포함으로 묻는
  //  판정(초점 잃은 키·폴더 창의 색 단축키)이 패널의 단추를 이 툴바(와 이 툴바를 품은 창) 안의 것으로 본다(lib/keyGate floatHost).
  const floatId = useId();
  const barRef = useRef<HTMLDivElement>(null);
  const floatRef = useRef<HTMLDivElement>(null);
  // 툴바를 감싼 잠금(<main inert> — 폴더 창을 닫은 직후 낡은 목록을 보이는 동안)은 body 로 나간 패널에 닿지 않는다 — 그릴 때마다 따라 건다.
  useLayoutEffect(() => {
    floatRef.current?.toggleAttribute("inert", !!barRef.current?.closest("[inert]"));
  });
  // 이 툴바를 품은 창(폴더 창·'생성 결과' 창)의 카드를 끄는 동안 패널은 놓기를 가리지 않는다. body 로 나온 패널은 창 밖의 놓을 자리
  //  (사이드바 폴더·하단 프롬프트)보다 앞에 뜨는데, '생성 결과' 창이 끄는 동안 제 막에 거는 클릭통과(.drag-through)를 더는 물려받지
  //  못한다 — 패널이 덮은 자리에 놓은 카드가 폴더에 담기지 않았다(Codex 코드 리뷰). 폴더 창에서는 패널이 프롬프트(152) 위로 올라와
  //  같은 일이 생긴다. 그 창과 같은 박자로 한다(components/scene/SceneVariantPopup): dragstart 가 끝난 **한 박자 뒤**에 걸고(그 안에서
  //  히트 판정을 바꾸면 브라우저가 끌기를 버린다), 막힌 끌기(preventDefault — dragend 가 오지 않는다)에는 걸지 않고, dragend·drop·
  //  (dragend 없이 끝난 끌기 뒤의) mouseup 에 푼다. 잡는 단계로 듣는다 — 카드의 그립은 dragstart 전파를 멈춘다.
  //  패널 안에서 시작한 끌기(태그 순서 바꾸기)는 창 밖이라 걸리지 않는다. 창 밖 툴바의 패널(보통 탭)은 전과 같다.
  useEffect(() => {
    if (!tagPanelOpen) return;
    let timer: number | null = null;
    const pass = (on: boolean) => {
      if (floatRef.current) floatRef.current.style.pointerEvents = on ? "none" : "";
    };
    const onStart = (e: DragEvent) => {
      const win = barRef.current?.closest(".folder-peek, .scene-varwin");
      if (!win || !win.contains(e.target as Node)) return;
      if (timer !== null) window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        timer = null;
        if (!e.defaultPrevented) pass(true);
      }, 0);
    };
    const onEnd = () => {
      if (timer !== null) window.clearTimeout(timer);
      timer = null;
      pass(false);
    };
    document.addEventListener("dragstart", onStart, true);
    window.addEventListener("dragend", onEnd, true);
    window.addEventListener("drop", onEnd, true);
    window.addEventListener("mouseup", onEnd, true);
    return () => {
      document.removeEventListener("dragstart", onStart, true);
      window.removeEventListener("dragend", onEnd, true);
      window.removeEventListener("drop", onEnd, true);
      window.removeEventListener("mouseup", onEnd, true);
      onEnd();
    };
  }, [tagPanelOpen]);
  // 단추 창을 S·T·C 묶음 끝에 붙이는 툴바 — 라이브러리(보기 창) · 씬 캔버스(Fill · Hide failed · Activity, Jay 2026-10-30). 그 밖(히스토리 보기)은 옛 단추가 묶음 밖에
  const canvasMenu = sceneCanvas && onToggleHideFailed
    ? { hideFailed, onToggleHideFailed, failedCount, onClearFailed: () => setConfirmClear(true) }
    : undefined;
  const menuInFilters = (!boardMode && !!onSetMasonry) || !!canvasMenu;
  // 실패·차단 정리를 단추 창의 Activity 로 옮긴 툴바(필터 창 · 씬 캔버스 창)는 빨간 단추가 없다
  const clearInMenu = (!!workspaceFilter && !!onToggleHideFailed) || !!canvasMenu;
  // 캔버스 목록을 볼 때는 크기 조절이 보드 줌 대신 목록 카드 크기(Jay 12-03)
  const listSize = canvasView?.list ? canvasView : null;
  // 캔버스 안에서는 Card size 가 생성·레퍼런스 카드 크기(Jay 12-10) — 캔버스 줌은 그대로 네비게이터 위 막대
  const shapes = sceneCanvas && !listSize ? canvasCards : undefined;
  const cardSize = listSize ?? shapes ?? null;
  const zoom = cardSize ? undefined : onZoomValue;
  const viewControls = (
    <ViewControls
      fitContain={!fill}
      onToggleFit={onToggleFill}
      scale={cardSize ? cardSize.scale : zoom ? (zoomValue ?? 1) : scale}
      onScale={(v) => (cardSize ? cardSize.onScale(v) : zoom ? zoom(v) : onScale(v))}
      scaleMin={zoom ? 0.3 : 0.7}
      scaleMax={zoom ? 2.5 : 1.7}
      sizeTitle={zoom ? "화면 확대/축소" : listSize?.sizeOff ? "리스트 보기에서는 카드 크기를 바꿀 수 없습니다" : "카드 크기"}
      sizeOff={!!listSize?.sizeOff}
      layout={layout}
      groupByDate={groupByDate}
      onSelectLayout={onLayout}
      onToggleGroupByDate={onToggleGroupByDate}
      showLayout={!boardMode}
      masonry={masonry}
      onSetMasonry={boardMode ? undefined : onSetMasonry}
      hideSize={sceneCanvas && !cardSize}
      graphLayout={shapes?.shape}
      onGraphLayout={shapes?.onShape}
      canvas={canvasMenu}
      t={t}
    />
  );
  // 모든 캔버스 목록을 볼 때도 윗줄은 캔버스 화면 그대로 — 끝 손잡이가 왼쪽 트리 사이드바를 접는다(Jay 12-02 '그대로 두기'). 다른 창에 떠 있을 때(away)만 개수 줄
  if (canvasView?.away && !canvasView.list) return <div className="lib-toolbar">
    <span className="lib-count">{t("캔버스")} · {t("{n}개").replace("{n}", String(canvasView.count))}</span>
  </div>;
  return (
    <div className="lib-toolbar" ref={barRef} data-float-owner={floatId}>
      {/* 필터 사이드바 여닫기 — 줄 흐름 밖, 사이드바 끝선 위의 손잡이(시안 C). 캔버스는 폴더 사이드바가 있어 표시. */}
      {(showFilterToggle ?? !boardMode) && (
        <SidebarEdgeToggle open={filtersOpen} onToggle={onToggleFilters}
          title={filtersOpen ? t("필터 사이드바 닫기") : t("필터 사이드바 열기")} />
      )}
      {/* 미디어 타입 — 4개 점 슬라이더(전체·이미지·영상·오디오). 슬라이드/점클릭 모두 전환.
          data-type 으로 선택 타입별 색(전체=라임·이미지=파랑·영상=보라·오디오=주황)을 CSS 가 입힌다. */}
      <div className="lib-hist-slider" data-type={typeFilter} title="미디어 타입 — 슬라이드로 전환">
        <span className="lib-hist-label">{t(typeLabel)}</span>
        <div className="lib-hist-range">
          <div className="lib-hist-ticks">
            {MEDIA_FILTER_OPTIONS.map((o, i) => (
              <button
                key={o.v}
                type="button"
                className={"lib-hist-tick" + (i === typeIndex ? " on" : "")}
                title={t(o.label)}
                onClick={() => onTypeFilter(o.v)}
              />
            ))}
          </div>
          <input
            type="range"
            min={0}
            max={MEDIA_FILTER_OPTIONS.length - 1}
            step={1}
            value={typeIndex}
            onChange={(e) => onTypeFilter(MEDIA_FILTER_OPTIONS[Number(e.target.value)].v)}
            onPointerDown={(e) => dropFocusAfterPress(e.currentTarget)} // 마우스 조작이 끝나면 초점을 내려놓는다(lib/keyGate)
          />
        </div>
      </div>

      <span className="lib-count">
        {folderCards?.summary
          ? `${t(folderCards.summary.top ? "에피소드" : "컷")} ${folderCards.summary.folders} · ${folderCards.summary.items}${t("건")}`
            + (folderCards.summary.note ? ` · ${folderCards.summary.note}` : "")
          : folderCards?.pending
          ? `${t(folderCards.pending.top ? "에피소드" : "컷")} · ${t("불러오는 중")}`
          : <>{t(typeLabel)} · {count}{countMore ? "+" : ""}{t("건")}{loading && ` · ${t("로딩")}`}</>}
      </span>
      {folderCards && (
        <span className="lib-cut-seg" role="group" aria-label={t("폴더 묶음 보기")}>
          <button
            type="button"
            className={folderCards.on ? "on" : ""}
            aria-pressed={folderCards.on}
            title={t("바로 아래 폴더(컷)마다 카드 한 장으로 묶어 보기")}
            onClick={() => folderCards.onChange(true)}
          >
            {t("모음")}
          </button>
          <button
            type="button"
            className={folderCards.on ? "" : "on"}
            aria-pressed={!folderCards.on}
            title={t("이 폴더 아래의 생성물을 한 장씩 모두 보기")}
            onClick={() => folderCards.onChange(false)}
          >
            {t("전체")}
          </button>
        </span>
      )}
      {/* 필터 창이 있는 툴바는 그 창의 Activity 로 옮겼다(Jay 2026-10-30) — 없는 툴바(캔버스·구성 보드)만 이 단추 */}
      {!clearInMenu && failedCount > 0 && (
        <button
          className="lib-clear-failed"
          title="실패·NSFW 차단 등 비정상 생성물을 휴지통으로 (복구 가능 · 힉스필드 원본엔 영향 없음)"
          onClick={() => setConfirmClear(true)}
        >
          실패·차단 정리 ({failedCount})
        </button>
      )}
      {confirmClear && (
        <HostConfirm label={t("실패·차단 정리")} title={`🗑 ${t("실패·차단 정리")}`} confirmLabel={t("정리")} cancelLabel={t("취소")}
          onConfirm={() => { setConfirmClear(false); onClearFailed(); }} onCancel={() => setConfirmClear(false)}>
          {t("실패·차단된 생성물 {n}건을 휴지통으로 보낼까요?").replace("{n}", String(failedCount))}
          <br />
          {t("휴지통 보기에서 되살릴 수 있고, 힉스필드 원본은 그대로입니다.")}
        </HostConfirm>
      )}

      <div className="lib-tools">
        {/* 인스턴트 필터: 골드(최종만) · 컬러 dot · S(팀 공유만) · T(태그) · C(코멘트) */}
        <div className="assets-filters">
          {workspaceFilter && (
            <LibraryWorkspaceFilter {...workspaceFilter} activity={onToggleHideFailed ? {
              hideFailed, onToggleHideFailed, failedCount, onClearFailed: () => setConfirmClear(true),
            } : undefined} />
          )}
          <ColorFilterDots
            colorDots={colorDots}
            activeColors={colorFilter}
            onToggleColor={onToggleColor}
            grayOn={grayOn}
            onToggleGray={onToggleGray}
            finalOnly={finalOnly}
            onToggleFinal={onToggleFinal}
          />
          <div className="lib-review-filter" ref={reviewMenuRef}>
            <button
              className={"af-btn" + (reviewFilter === "resolve" ? " lib-review-resolve" :
                (sharedOnly ? " on" : "") + (reviewFilter === "held" ? " held" : ""))}
              title={reviewFilter === "resolve" ? resolveTitle : reviewLabels[reviewFilter]}
              aria-label={reviewLabels[reviewFilter]}
              aria-pressed={sharedOnly}
              aria-expanded={reviewMenuOpen}
              onClick={() => { setReviewMenuOpen(false); onToggleShared(); }}
              onContextMenu={(event) => {
                if (!onReviewFilter) return;
                event.preventDefault();
                setReviewMenuOpen((open) => !open);
              }}
            >{reviewFilter === "resolve" ? resolveIcon : "S"}</button>
            {reviewMenuOpen && onReviewFilter && (
              <div className="lib-review-alternatives">
                {REVIEW_FILTERS.filter(filter => filter !== reviewFilter).map(filter => (
                  <button
                    key={filter}
                    className={"af-btn" + (filter === "resolve" ? " lib-review-resolve" : filter === "held" ? " on held" : " on")}
                    title={reviewLabels[filter]}
                    aria-label={reviewLabels[filter]}
                    onClick={() => {
                      onReviewFilter(filter);
                      if (filter === "resolve" && !sharedOnly) onToggleShared();
                      setReviewMenuOpen(false);
                    }}
                  >{filter === "resolve" ? resolveIcon : "S"}</button>
                ))}
              </div>
            )}
          </div>
          <button
            className={"af-btn" + (tagPanelOpen || tagFilter.size ? " on" : "")}
            title="태그로 필터 (다시 누르면 닫힘 + 해제)"
            onClick={onToggleTagPanel}
          >
            T
          </button>
          <button
            className={
              "af-btn af-c" +
              (commentOnly ? " on" : "") +
              (hasUnread && !commentOnly ? " alert" : "")
            }
            title={
              hasUnread
                ? "코멘트가 있는 생성본만 보기 (미확인 코멘트 있음)"
                : "코멘트가 있는 생성본만 보기"
            }
            onClick={onToggleComment}
          >
            C
          </button>
          {tagPanelOpen && createPortal(
            <div ref={floatRef} data-float-of={floatId}>
              <TagFilterPanel
                tags={tags}
                activeTags={tagFilter}
                panelRef={tagPanelRef}
                pos={tagPos}
                size={tagSize}
                onHeadMouseDown={onTagHeadDown}
                onClear={onClearTags}
                onClose={onToggleTagPanel}
                onSelectTag={onSelectTag}
                onDeleteTag={onDeleteTag}
                orderKey="ch.lib.tagOrder"
              />
            </div>,
            document.body,
          )}
          {/* 보기 단추(창)는 S·T·C 와 같은 묶음에 붙인다 — 따로 두면 툴바 간격(10+12px)만큼 떨어져 보였다(Jay 2026-10-30) */}
          {menuInFilters && viewControls}
        </div>
        {!menuInFilters && viewControls}
      </div>
    </div>
  );
}
