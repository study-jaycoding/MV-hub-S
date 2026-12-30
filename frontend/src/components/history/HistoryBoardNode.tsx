import { memo, useRef } from "react";
import { APP_EVENTS, dispatchAppEvent } from "../../lib/appEvents";
import { DRAG_TYPES } from "../../lib/dragTypes";
import { downloadGeneration, downloadName } from "../../lib/download";
import { thumbOf } from "../../lib/media";
import { generationStatusLabelFor, generationStatusTitle, isRecoveryRequired } from "../../lib/generationDisplay";
import { useT } from "../../lib/i18n";
import { getBinding, prettyBinding } from "../../lib/shortcuts";
import { inBoardFolder, matchesBoardFilters } from "../../lib/boardFilters";
import { canOpenWorkspaceReview, canShowShareAction, reviewState, workspaceReviewAllowed, workspaceReviewOptions, type ReviewAction, type ReviewFilter } from "../../lib/generationReview";
import type { Generation, InfoTarget, PreviewTarget } from "../../types";
import { MediaThumbnail } from "../MediaThumbnail";
import { ReviewPicker } from "../generation/ReviewPicker";
import { FinalStar } from "../generation/reviewOptions";
import { RecoveryMemo } from "../generation/RecoveryMemo";
import { InfoIcon } from "../common/ViewIcons";
import { ktPreviewLoaded, checkKtPreview, isKtResult } from "../../lib/ktResult";
import { ResultMark } from "../KtResultMark";
import { isKtDraft, resultMark } from "../../lib/resultOrigin";
import { isDraftGeneration } from "../../lib/seedanceDraft";

type SConfirm = { id: string } | null;

interface ViewProps {
  generation: Generation;
  x: number;
  y: number;
  width: number;
  height: number;
  isRoot: boolean;
  isSelected: boolean;
  onLine: boolean;
  offLine: boolean;
  fill: boolean;
  disabled: boolean;
  typeFilter: "all" | "image" | "video" | "audio";
  colorFilter?: Set<string>;
  tagFilter?: Set<string>;
  sharedOnly: boolean;
  reviewFilter?: ReviewFilter;
  resolveKeys?: ReadonlySet<string>;
  commentOnly: boolean;
  finalOnly: boolean;
  // 캔버스에서 폴더를 선택했을 때, 그 폴더(하위 포함) 밖 카드를 흐리게(딤) — 어떤 게 들어갔는지
  // 한눈에. path==="" 는 프로젝트 루트(전체) 선택이라 프로젝트만 일치하면 됨. 없으면 폴더 딤 없음.
  folderSel?: { projectId: string; path: string } | null;
  onPreview: (target: PreviewTarget) => void;
  onInfo: (target: InfoTarget) => void;
  folderChip?: string; // 아래 변 가운데의 폴더 이름표 글자 — 표시만(캔버스 생성 카드, Jay 14A). 비면 안 단다
}
export interface HistoryBoardNodeActions {
  sConfirm: SConfirm;
  mayFinalize?: boolean;
  onSClick: (generation: Generation) => void;
  onSConfirmYes: (generation: Generation, action: ReviewAction) => void;
  onSConfirmNo: () => void;
  onRegenerate: (generation: Generation) => void;
  onTag?: (generation: Generation) => void; // T → 태그 편집(있을 때만 버튼 표시)
  onOpenComments?: (generation: Generation) => void; // C → 코멘트 스레드(있을 때만 버튼 표시)
  onOpenFolder?: (generation: Generation, button: number) => void; // 이름표가 붙은 노드의 우클릭 — 그 폴더의 창(button = contextmenu 의 것)
  onItemMenu?: (generation: Generation, x: number, y: number, button: number) => void; // 이름표 없는 노드(더 들어갈 곳 없음)의 우클릭 — 메뉴(Jay 12-14)
}
const NOOP = () => {};
// 읽기 형태 안에서만 쓰는 빈 값 — 공유(S)·태그·코멘트·재생성 단추를 그리지 않는다(받는 속성에는 변경 콜백이 없다)
const READ_ONLY: HistoryBoardNodeActions = { sConfirm: null, mayFinalize: true, onSClick: NOOP, onSConfirmYes: NOOP, onSConfirmNo: NOOP, onRegenerate: NOOP };

//  읽기 형태(mode "read") — GPU 보기 모드의 덧판·숨은 측정 칸. 미리보기(더블클릭)·정보(ⓘ·휠클릭)만 — 재사용(⠿)·@·⤓·↻·S·T·C·폴더 창 없음.
export const HistoryBoardNode = memo(function HistoryBoardNode(props: (ViewProps & HistoryBoardNodeActions & { mode?: "edit" }) | (ViewProps & { mode: "read" })) {
  const read = props.mode === "read";
  const {
    generation, x, y, width, height, isRoot, isSelected, onLine, offLine, fill, disabled, typeFilter, colorFilter, tagFilter, sharedOnly,
    reviewFilter = "shared", resolveKeys, commentOnly, finalOnly, folderSel, onPreview, onInfo, folderChip,
  } = props;
  const { sConfirm, mayFinalize = true, onSClick, onSConfirmYes, onSConfirmNo, onRegenerate, onTag, onOpenComments, onOpenFolder, onItemMenu } = read ? READ_ONLY : props;
  const t = useT();
  // 대체 S/★ 버튼이 없는 읽기 전용 배지는 호버 중에도 남기고, T/C 버튼 자리를 비킨다.
  const showShareAction = !read && generation.status === "done" && canShowShareAction(generation, mayFinalize);
  const sfReadonly = (generation.shared || generation.is_final) && !showShareAction;
  const sButtonRef = useRef<HTMLButtonElement>(null);
  const picking = sConfirm?.id === generation.id; // S 옆에 창이 떠 있다 — 이 노드만 흐려진다
  const asset = generation.assets[0];
  const pendingPath = isKtResult(asset?.file_path) ? asset?.file_path : undefined;
  const thumb = thumbOf(generation);
  // 판정은 lib/boardFilters — '생성 결과' 창도 같은 기준을 쓴다(창은 필터에 안 맞으면 걸러 내고, 폴더 밖이면 흐리게).
  const origin = resultMark(generation);
  const dimmed =
    !matchesBoardFilters(generation, { typeFilter, colorFilter, tagFilter, sharedOnly, reviewFilter, resolveKeys, commentOnly, finalOnly }) ||
    !inBoardFolder(generation, folderSel);

  return (
    <div
      data-id={generation.id}
      className={
        "linb-node" +
        (isRoot ? " root" : "") +
        (onLine && !isSelected && !isRoot ? " mainline" : "") +
        (isSelected ? " sel" : "") +
        (generation.is_final ? " final" : "") +
        (sfReadonly ? " sf-readonly" : "") +
        (generation.color || generation.is_final ? " has-cbar" : "") +
        (folderChip ? " has-folder" : "") +
        (disabled ? " disabled" : "") +
        (!generation.shared && !generation.is_mine ? " unshared" : "") +
        (offLine ? " offline" : "") +
        (fill ? "" : " fit-contain") +
        (dimmed ? " dimmed" : "") +
        (picking ? " s-picking" : "")
      }
      style={{ left: x, top: y, width, height }}
      // 줄마다 한 가지 — 프롬프트(“ 로 묶어 설명 창이 나누지 않게) · 조작 키 두 줄(캔버스 설명 창 NodeTip, Jay 2026-10-30)
      title={`“${generation.prompt.slice(0, 80)}”\n클릭 = 선택 · 드래그 = 옮기기(여럿 골랐으면 함께) · 더블클릭 = 미리보기\n휠클릭 = 정보 · ${prettyBinding(getBinding("boardDisable"))} = 비활성 · ${prettyBinding(getBinding("boardArrange"))} = 자동 정렬 · 배경 드래그 = 여러 개 고르기`}
      onMouseEnter={(e) => {
        const video = e.currentTarget.querySelector("video") as HTMLVideoElement | null;
        if (video) {
          video.muted = true; // React <video muted> 반영 버그 → 재생 직전 무음 강제(썸네일 호버 무음)
          video.play().catch(() => {});
        }
      }}
      onMouseLeave={(e) => {
        const video = e.currentTarget.querySelector("video") as HTMLVideoElement | null;
        if (video) {
          video.pause();
          video.currentTime = 0;
        }
      }}
      onDoubleClick={() =>
        asset &&
        onPreview({
          url: asset.file_path,
          type: asset.type,
          name: generation.prompt.slice(0, 50),
          genId: generation.id,
          thumb,
        })
      }
      onAuxClick={(e) => {
        if (e.button === 1) {
          e.preventDefault();
          onInfo({ kind: "generation", gen: generation, x: e.clientX, y: e.clientY });
        }
      }}
      onMouseDown={(e) => e.button === 1 && e.preventDefault()}
      // 폴더 이름표가 붙은 노드 = 그 폴더 창, 이름표 없는 노드 = 메뉴(더 들어갈 곳이 없다 — Jay 12-14 시안 deepest_menu_v1). 둘 다 없으면 브라우저 메뉴
      onContextMenu={folderChip && onOpenFolder ? (e) => {
        e.preventDefault();
        onOpenFolder(generation, e.button);
      } : onItemMenu ? (e) => {
        e.preventDefault();
        onItemMenu(generation, e.clientX, e.clientY, e.button);
      } : undefined}
    >
      <MediaThumbnail
        thumb={thumb}
        isVideo={asset?.type === "video"}
        isAudio={asset?.type === "audio"}
        src={asset?.file_path}
        onLoad={pendingPath ? () => ktPreviewLoaded(pendingPath) : undefined}
        onError={pendingPath ? () => void checkKtPreview(pendingPath) : undefined}
        keep // 씬을 다시 열 때 그림이 늦게 차지 않게(lib/keptThumbs)
        fallback={
          <span className={"linb-ph status-" + generation.status + (isRecoveryRequired(generation) ? " recovery" : "")} title={generationStatusTitle(
            generation.status, generation.error, generation.execution_phase, generation.provider_status,
            generation.last_checked_at, generation.next_check_at,
          )}>
            {/* 제출 확인 필요 — 라이브러리 카드와 같은 확인 쪽지(Jay 2026-11-26) */}
            {isRecoveryRequired(generation)
              ? <RecoveryMemo gen={generation} compact />
              : generationStatusLabelFor(generation.status, generation.error, generation.execution_phase)}
          </span>
        }
      />
      {(asset?.type === "video" || asset?.type === "audio") && <span className="linb-vid">▶</span>}
      {(isDraftGeneration(generation) || isKtDraft(generation)) && <span className="linb-draft">Draft</span>}
      {isRoot && <span className="linb-tag root-tag">원본</span>}
      {(generation.shared || generation.is_final) && (
        <span
          className={"linb-sf" + (generation.is_final ? " final" : generation.is_held ? " shared held" : " shared")}
          title={t(generation.is_final ? "최종(골드)" : generation.is_held ? "보류" : "팀 공유됨")}
        >
          {generation.is_final ? <FinalStar /> : "S"}
        </span>
      )}
      {(generation.color || generation.is_final) && (
        <span
          className={"linb-colorbar" + (generation.is_final ? " final" : "")}
          style={generation.is_final ? undefined : { background: generation.color || undefined }}
        />
      )}
      <ResultMark origin={origin} pending={!!pendingPath} />
      {folderChip && (
        // 라이브러리 카드 아래 변의 이름표와 같은 부품(generations.css .card-bottom·.card-folder.static) — 누를 수 없고
        //  클릭·더블클릭·끌기는 노드(카드)로 통과한다. 놓는 자리·단추 비킴은 scene.css
        <div className={origin ? `card-bottom with-${origin}` : "card-bottom"}>
          <span className="card-folder static">
            <span>{folderChip}</span>
          </span>
        </div>
      )}

      <div className="linb-ov" onMouseDown={(e) => e.stopPropagation()}>
        <div className="linb-ov-top">
          {showShareAction && (
            <button
              ref={sButtonRef}
              className={
                "linb-ov-btn s-anchor" +
                (generation.shared ? " on" : "") +
                (generation.is_final ? " final" : generation.is_held ? " held" : "")
              }
              title={t(canOpenWorkspaceReview(generation, mayFinalize) ? "클릭하여 공유 상태 변경"
                : generation.is_final ? "최종(골드)" : generation.is_held ? "보류" : "팀 공유됨")}
              onClick={(e) => {
                e.stopPropagation();
                if (e.detail <= 1) onSClick(generation); // 더블클릭의 둘째 클릭은 열린 창을 닫지 않는다
              }}
              onDoubleClick={(e) => e.stopPropagation()} // 노드의 더블클릭(미리보기)으로 새지 않게
            >
              {generation.is_final ? <FinalStar /> : "S"}
            </button>
          )}
          {onTag && (
            <button
              className={"linb-ov-btn" + (generation.tags.length ? " on" : "")}
              title={
                generation.tags.length
                  ? `태그: ${generation.tags.join(", ")} · 클릭=편집`
                  : "태그 편집"
              }
              onClick={(e) => {
                e.stopPropagation();
                onTag(generation);
              }}
            >
              T
            </button>
          )}
          {onOpenComments && (
            <button
              className={"linb-ov-btn" + (generation.has_unread ? " alert" : "")}
              title={
                generation.has_unread
                  ? `새 코멘트 · 총 ${generation.comment_count}개`
                  : generation.comment_count
                    ? `코멘트 ${generation.comment_count}개`
                    : "코멘트 스레드 열기"
              }
              onClick={(e) => {
                e.stopPropagation();
                onOpenComments(generation);
              }}
            >
              C
            </button>
          )}
          <button
            className="linb-ov-btn ov-info"
            style={{ marginLeft: "auto" }}
            title="정보"
            onClick={(e) => onInfo({ kind: "generation", gen: generation, x: e.clientX, y: e.clientY })}
          >
            <InfoIcon />
          </button>
        </div>
        {!read && <span
          className="linb-ov-btn linb-ov-drag linb-ov-grip"
          draggable
          title="클릭 또는 끌어내려 프롬프트 재사용(프롬프트·옵션 불러오기)"
          onMouseDown={(e) => e.stopPropagation()}
          onClick={(e) => {
            e.stopPropagation();
            dispatchAppEvent(APP_EVENTS.reusePrompt, generation.id); // 클릭만으로도 재사용
          }}
          onDragStart={(e) => {
            e.dataTransfer.setData(DRAG_TYPES.generation, generation.id);
            e.dataTransfer.effectAllowed = "copy";
          }}
        >
          ⠿
        </span>}
        {!read && <div className="linb-ov-bot">
          {asset && (
            <button
              className="linb-ov-btn"
              title="다운로드"
              onClick={() =>
                downloadGeneration(asset.file_path, generation.id, downloadName(generation, asset.type))
              }
            >
              ⤓
            </button>
          )}
          <button
            className="linb-ov-btn"
            title="레퍼런스로 사용 — 이 생성물을 @레퍼런스로 추가 (끌어내리면 프롬프트 재사용)"
            onClick={(e) => {
              e.stopPropagation();
              dispatchAppEvent(APP_EVENTS.addReference, generation.id);
            }}
          >
            @
          </button>
          <button
            className="linb-ov-btn"
            title="재생성 — 이 결과물에서 파생본 만들기"
            onClick={() => onRegenerate(generation)}
          >
            ↻
          </button>
        </div>}
      </div>
      {picking && (
        <ReviewPicker anchorRef={sButtonRef} state={reviewState(generation)} options={workspaceReviewOptions(generation)}
          allowed={workspaceReviewAllowed(mayFinalize)} onAction={(action) => onSConfirmYes(generation, action)} onCancel={onSConfirmNo} />
      )}
    </div>
  );
});
