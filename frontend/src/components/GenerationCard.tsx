// 결과 카드 — Higgsfield식 상호작용:
//  · 영상 썸네일 호버 시 자동 재생(음소거 루프), 벗어나면 정지
//  · 미디어 위 호버 오버레이 액션(정보·다운로드·미리보기·재생성·공유/가져오기)
//  · 좌상단 선택 체크박스(다중 선택 → 상단 일괄 작업 바)
// 그리드 모드 = 세로 카드, 리스트 모드 = 좌측 큰 썸네일 + 우측 상세 패널.
import { memo, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { api } from "../api";
import type { CardMark, Generation, InfoTarget, PreviewTarget } from "../types";
import { DRAG_TYPES } from "../lib/dragTypes";
import { notifyGenerationDragStart } from "../lib/peekDragOut";
import { APP_EVENTS, dispatchAppEvent } from "../lib/appEvents";
import { ackTeamFresh } from "../lib/teamSeen";
import type { GradeMode } from "../lib/gradeStep";
import { KtResultMark, ResultMark } from "./KtResultMark";
import { checkKtPreview, ktPreviewLoaded, isKtResult, useKtResult } from "../lib/ktResult";
import { thumbOf, thumbUrl } from "../lib/media";
import { folderChipLabel, folderFullLabel } from "../lib/folderLabel";
import { useClickSeparation } from "../lib/useClickSeparation";
import { isKtDraft, resultMark } from "../lib/resultOrigin";
import { isDraftGeneration } from "../lib/seedanceDraft";
import { upscaleBadge } from "../lib/upscaleModels";
import { MediaThumbnail } from "./MediaThumbnail";
import ktLogo from "../assets/kt-logo.svg";
import comfyLogo from "../assets/comfy-logo.svg";
import resolveLogo from "../assets/davinci-resolve.png";
import { resolveUsageKey, useResolveUsage } from "../lib/resolveUsage";
import { GenerationPending } from "./generation/GenerationPending";
import { useT } from "../lib/i18n";
import { useModelDisplayName } from "../lib/modelCatalog";
import {
  formatGenerationDate,
  generationListMeta,
  generationStatusLabelFor,
  generationStatusTitle,
  isRecoveryRequired,
  isStoppedByDelete,
  recoveryCardText,
  DELETED_UNFINISHED_HINT,
  DELETED_UNFINISHED_LABEL,
} from "../lib/generationDisplay";
import { ImageOffIcon } from "./common/ViewIcons";
import { InlinePromptRefs, hasInlinePromptRefs } from "./common/InlinePromptRefs";
import { GenerationReviewOverlay } from "./generation/GenerationReviewOverlay";
import { RecoveryMemo } from "./generation/RecoveryMemo";
import { ReviewPicker } from "./generation/ReviewPicker";
import { FinalStar } from "./generation/reviewOptions";
import { applyWorkspaceReview, canOpenWorkspaceReview, canShowShareAction, reviewTargets, reviewState, workspaceReviewAllowed, workspaceReviewOptions, type ReviewAction } from "../lib/generationReview";
import { GenerationCardStatusBar } from "./generation/GenerationCardStatusBar";
import { ClockIcon, FrameIcon, GemIcon, ModelIcon } from "./generation/GenerationCardIcons";
import { GenerationThumbOverlay } from "./generation/GenerationThumbOverlay";
import { LastViewedBadge } from "./scene/LastViewedBadge";
import { TEAM_SCOPE } from "../lib/generationViews";
import type { WorkspaceCommandOperation, WorkspaceCommandTarget } from "../lib/workspaceCommand";

interface Props {
  gen: Generation;
  readOnly?: boolean;
  tab: "my" | "team";
  myCreatorUid?: string | null; // 내 creator_uid — 팀 탭 '내 것/남의 것' 판별(worker_id 는 서버에서 항상 'me')
  layout?: "grid" | "list";
  fill?: boolean;
  selected?: boolean;
  resolveHighlighted?: boolean;
  onToggleSelect?: (id: string) => void;
  onSetSource: (g: Generation, name: string | null, isSource: boolean) => void; // 인라인 소스 등록
  onSetTags: (g: Generation, tags: string[]) => void; // 인라인 태그 저장
  onOpenComments: (g: Generation) => void; // C → 공유 코멘트 스레드 패널 열기
  // 인라인 편집 — 그리드가 소유(버튼·단축키 공통). 이 카드가 편집 대상이면 field, 아니면 null.
  editingField?: "source" | "tag" | null;
  onRequestEdit: (g: Generation, field: "source" | "tag") => void;
  onEditDone: () => void;
  onRegenerate: (g: Generation) => void;
  onPublish: (g: Generation) => void;
  onUnpublish: (g: Generation) => void;
  onFinalize: (g: Generation) => void; // v02 CMS: PM·Supervisor 최종(골드) 지정
  onUnfinalize: (g: Generation) => void; // 최종 해제
  onReview?: (g: Generation, action: ReviewAction) => void;
  onBulkReview?: (action: ReviewAction) => void;
  bulkReviewAllowed?: Record<ReviewAction, boolean>;
  canFinalize?: (g: Generation) => boolean; // 그 프로젝트의 PM·supervisor 나 전역 관리자일 때만 최종 가능(없으면 허용)
  onImport: (g: Generation) => void;
  onRestore: (g: Generation) => void; // 휴지통 복구
  dimDeleted?: boolean; // 지운 카드 흐림('함께 보기'만 true)
  onInfo: (t: InfoTarget) => void;
  onPreview: (t: PreviewTarget) => void;
  lastViewed?: boolean; // 생성 탭에서 마지막으로 크게 열어본 결과인가('Last viewed' 배지)
  onShowHistory?: (g: Generation) => void; // 히스토리 뱃지 클릭 → 가계 패널
  autoTagOptions?: string[]; // 내 전역(auto) 태그 목록 — 태그 에디터에서 # 한 번 더로 카드에 부여/해제
  onSetAutoTags?: (g: Generation, names: string[]) => void;
  onBulkAddTags?: (g: Generation, names: string[]) => void; // 다중선택 시 추가를 선택 전체에 적용
  onBulkRemoveTags?: (g: Generation, names: string[]) => void; // 다중선택 시 ×해제를 선택 전체에(공통 삭제)
  onBulkAddAutoTags?: (g: Generation, names: string[]) => void; // 다중선택 시 전역 부여를 선택 전체에
  onBulkRemoveAutoTags?: (g: Generation, names: string[]) => void; // 다중선택 시 전역 해제를 선택 전체에
  selectedCount?: number; // 이 카드가 다중선택에 포함될 때 N(에디터에 '선택 N개에 적용' 표시)
  onBulkGradeStep?: (mode: GradeMode) => void; // 다중선택 시 S(단일/더블)를 선택 전체에 등급 규칙으로 적용
  tagEditing?: boolean; // 다중선택 태그 편집 활성(편집 카드가 선택에 포함). 선택된 비포커스 카드에 스트립 표시
  tagGlobalMode?: boolean; // 포커스 에디터가 전역 모드인지 — 스트립 배지를 '전역 적용'으로
  onGlobalModeChange?: (on: boolean) => void; // 포커스 에디터의 전역모드 토글 보고
  onWorkspaceCommand?: (
    g: Generation,
    operation: WorkspaceCommandOperation,
    workspace: WorkspaceCommandTarget,
  ) => Promise<boolean>;
  thumbSize?: number; // 썸네일 요청 폭(px) — 그리드가 카드 표시크기×DPR 로 산출(작게 보이면 256). 없으면 512.
  fresh?: boolean; // 팀 탭 '새로 들어옴' — 라임 글로우(캔버스 방금생성과 같은 시각 언어)
  stateGlow?: boolean; // 내가 방금 공유·보류·최종으로 바꾼 카드 — 선택 전까지 상태색 빛(lib/stateGlow)
  // 폴더 이름표를 눌렀을 때 — 그 폴더의 생성물 창을 연다. 안 주면 이름표를 그리지 않는다(리스트는 글자만).
  onOpenFolder?: (g: Generation) => void;
  openedHere?: boolean; // 이 카드의 폴더 이름표로 폴더 창을 열었다 — 창 안에서 '방금 누른 카드' 표시
  mark?: CardMark; // 편집 탭이 연 폴더 창 — 타임라인에 넣은 카드의 표(같은 자리)
  // 편집 탭이 연 폴더 창 — 휠 클릭이 정보가 아니라 '넣을 트랙' 메뉴다. 여기서는 설명 글만 바꾼다(누름은 격자가 잡는 단계에서 받는다).
  wheelMenu?: boolean;
  showFolder?: boolean; // onOpenFolder 가 없어도 폴더 표를 '표시만' 한다(캔버스 '생성 결과' 창 — 누르기 없음)
  dimmed?: boolean; // 흐리게(캔버스에서 고른 폴더 밖). 호버하면 다시 선명
  menuScope?: string; // S 선택 창 열림을 가를 자리 — 같은 생성물 카드가 격자와 크게 보기에 함께 붙을 때(크게 보기 = "preview")
}

// 열린 등급 메뉴(팀 탭 S) — 카드 밖에 하나만 둔다(50회차). 팀 탭에 새 카드가 들어와 행이 바뀌면 격자가 그 카드를 다시 만들어
//  카드 안의 '열림'이 처음으로 돌아가, 고르던 메뉴가 사라졌다. 열 때의 상태(공유·보류·최종·선택 수·탭)를 같이 적어 두고, 상태가
//  바뀌면 열린 것으로 보지 않는다(전의 '바뀌면 닫는다'와 같다). 다른 카드의 메뉴를 열면 이것은 닫힌다.
let openReviewMenu: { id: string; sig: string } | null = null;
const reviewMenuListeners = new Set<() => void>();
function setOpenReviewMenu(next: { id: string; sig: string } | null) {
  if (openReviewMenu === next) return;
  openReviewMenu = next;
  reviewMenuListeners.forEach((listener) => listener());
}
const subscribeReviewMenu = (listener: () => void) => {
  reviewMenuListeners.add(listener);
  return () => { reviewMenuListeners.delete(listener); };
};
// 붙어 있는 카드 수(생성물별) — 행이 바뀌어 다시 만들어지는 카드는 같은 커밋 안에서 곧 다시 붙는다. 한 박자 뒤에도 없으면(스크롤로
//  사라짐·목록에서 빠짐) 그 메뉴는 닫는다 — 돌아왔을 때 저절로 열려 있지 않게.
const mountedCards = new Map<string, number>();

function GenerationCardImpl({
  gen,
  readOnly = false,
  tab,
  myCreatorUid,
  layout,
  thumbSize,
  fresh = false,
  stateGlow = false,
  onOpenFolder,
  openedHere = false,
  mark,
  wheelMenu = false,
  showFolder = false,
  dimmed = false,
  menuScope,
  fill = true,
  selected = false,
  resolveHighlighted = false,
  onToggleSelect,
  onSetSource, // (생성탭 S는 공유로 전환 — 소스 편집 경로는 사용 안 함, 에디터 호환용으로만 유지)
  onSetTags,
  autoTagOptions,
  onSetAutoTags,
  onBulkAddTags,
  onBulkRemoveTags,
  onBulkAddAutoTags,
  onBulkRemoveAutoTags,
  selectedCount,
  onBulkGradeStep,
  tagEditing,
  tagGlobalMode,
  onGlobalModeChange,
  onWorkspaceCommand,
  onOpenComments,
  editingField,
  onRequestEdit,
  onEditDone,
  onRegenerate,
  onPublish,
  onUnpublish,
  onFinalize,
  onUnfinalize,
  onReview,
  onBulkReview,
  bulkReviewAllowed,
  canFinalize,
  onImport,
  onRestore,
  dimDeleted = true,
  onInfo,
  onPreview,
  onShowHistory,
  lastViewed,
}: Props) {
  // 언어를 바꾼 즉시 상태 문구가 다시 그려지도록 구독한다(문구 번역은 generationDisplay 가 한다).
  const t = useT();
  const modelName = useModelDisplayName();
  const kt = useKtResult(gen.assets?.[0]?.file_path);
  const asset = kt.path && gen.assets?.[0] && kt.path !== gen.assets[0].file_path
    ? { ...gen.assets[0], file_path: kt.path } : gen.assets?.[0]; // 프록시·백필 스키마 어긋남 방어 — assets 부재 시 카드만 빈 썸네일
  const isVideo = asset?.type === "video";
  // 리사이즈 썸네일(작은 이미지 디코딩 → 그리드 즉시 표시). 로컬 /media·공유받은 원격 URL 모두 적용.
  // 영상도 poster가 없으면 media-thumb 첫 프레임 캐시를 사용한다. 요청 폭은 그리드가
  // 표시크기×DPR 로 준 값(작게 보이면 256 → 디코딩 메모리 1/4). 없으면 512.
  const thumb = thumbOf(asset ? { assets: [asset] } : gen, thumbSize ?? 512);
  const isList = layout === "list";
  // 테두리의 상태색(공유 라임·보류 빨강·최종 골드·실패 빨강) — 휴지통 카드는 상태 표시 대상이 아니다. 실패·차단은 공유될 수 없어 검토 상태와 겹치지 않는다.
  // 제출 확인 필요는 실패로 끝난 것도 빨간 틀이 아니라 확인 쪽지로 보인다(Jay 2026-11-26)
  const failed = (gen.status === "failed" || gen.status === "nsfw") && !isRecoveryRequired(gen);
  // 휴지통 카드의 running·pending = 지울 때의 값(진행 아님) — 생성 중 로고·글자 대신 멈춘 '완료 전에 지움'(Jay 2026-11-26)
  const stoppedByDelete = isStoppedByDelete(gen) && !isRecoveryRequired(gen);
  const statusTitle = stoppedByDelete ? t(DELETED_UNFINISHED_HINT) : generationStatusTitle(
    gen.status, gen.error, gen.execution_phase, gen.provider_status, gen.last_checked_at, gen.next_check_at,
  );
  const stateClass = gen.deleted ? "" : failed ? "failed" : reviewState(gen) === "unshared" ? "" : reviewState(gen);
  const videoRef = useRef<HTMLVideoElement>(null);
  // T 버튼 → 적용된 태그 목록 팝업(보기/✕삭제). 태그 '입력'은 # 키(editingField) 로만 — 에셋과 동일.
  const reviewSig =`${gen.shared}|${gen.is_held}|${gen.is_final}|${selectedCount}|${tab}`;
  // 열림의 열쇠 — 자리가 다르면 같은 생성물이라도 따로다(전엔 격자 카드가 크게 보기 카드의 창을 '상태가 바뀐 것'으로 보고 바로 닫았다, 11-09 Jay)
  const menuId = menuScope ? `${menuScope}:${gen.id}` : gen.id;
  // 이 카드의 것이 열렸을 때만 값이 생긴다 — 다른 카드의 메뉴가 열리고 닫혀도 이 카드는 다시 그리지 않는다
  const openSig = useSyncExternalStore(subscribeReviewMenu, () => (openReviewMenu?.id === menuId ? openReviewMenu.sig : null));
  const confirmReview = openSig === reviewSig;
  const setConfirmReview = (open: boolean) => {
    if (open) setOpenReviewMenu({ id: menuId, sig: reviewSig });
    else if (openReviewMenu?.id === menuId) setOpenReviewMenu(null);
  };
  // 열린 뒤 상태가 바뀌었으면 닫는다 — 되돌아와도 다시 열리지 않게(전의 효과와 같다)
  useEffect(() => {
    if (openSig !== null && openSig !== reviewSig) setOpenReviewMenu(null);
  }, [openSig, reviewSig]);
  useEffect(() => {
    const id = menuId;
    mountedCards.set(id, (mountedCards.get(id) ?? 0) + 1);
    return () => {
      const left = (mountedCards.get(id) ?? 1) - 1;
      if (left > 0) mountedCards.set(id, left);
      else mountedCards.delete(id);
      queueMicrotask(() => {
        if (!mountedCards.has(id) && openReviewMenu?.id === id) setOpenReviewMenu(null);
      });
    };
  }, [menuId]);
  // 미디어 로드 실패(원본 URL 죽음 = 힉스필드에서 삭제 등) → '원본 없음' 흐림 표시(즉시 감지 신호).
  // 소스가 바뀌면(리로드로 캐시 URL 전환 등) 초기화해 다시 시도.
  const [broken, setBroken] = useState(false);
  useEffect(() => setBroken(false), [asset?.file_path, thumb]);
  const sClick = useClickSeparation(220); // 여러 장 고른 채 누르는 S 의 단일/더블 분리
  // 다중선택 중(이 카드도 포함)이면 S 는 선택 전체에 등급 규칙으로 적용(개별 확인 UI 대신 인앱 모달).
  const isMultiGrade = selected && (selectedCount ?? 1) > 1 && !!onBulkGradeStep;
  // 최종(골드) 지정/해제는 그 프로젝트의 PM·supervisor 와 전역 관리자만.
  const mayFinalize = canFinalize ? canFinalize(gen) : true;
  const teamMenu = tab === "team" && (gen.shared || isMultiGrade); // 공유 탭 항목(지금 상태를 뺀 나머지). 그 밖은 워크스페이스 항목(lib/generationReview)
  const bulkMenu = teamMenu && isMultiGrade; // 공유 탭 여러 장 — 한꺼번에 바뀌어 카드 안 창 + Yes/No 를 유지한다
  const canOpenMenu = teamMenu || canOpenWorkspaceReview(gen, mayFinalize);
  const sButtonRef = useRef<HTMLButtonElement>(null);
  const picking = confirmReview && !bulkMenu; // S 옆에 창이 떠 있다 — 이 카드만 흐려진다
  const onSClick = (clickCount: number) => {
    if (confirmReview) {
      if (clickCount <= 1) setConfirmReview(false); // 열린 창은 S 를 다시 눌러 닫는다. 더블클릭의 둘째 클릭은 열린 채로 둔다
      return;
    }
    if (isMultiGrade && !teamMenu) {
      sClick.onClick(() => onBulkGradeStep!("single"));
      return;
    }
    if (canOpenMenu) setConfirmReview(true);
  };
  const onSDouble = () => {
    // 더블클릭은 여러 장 고른 워크스페이스에만 있다. 메뉴가 열리면 가림 배치와 무관하게 명시적 확인만 허용한다.
    if (isMultiGrade && !teamMenu && !confirmReview) sClick.onDouble(() => onBulkGradeStep!("double"));
  };

  // S/★ 버튼 노출 판정 — 본인 카드뿐 아니라:
  //  · 최종 권한자(그 프로젝트 PM·supervisor/global admin)는 '공유된' 남의 카드에도 S 가 보여 최종 지정 가능
  //  · 최종(골드) 카드는 누구에게나 ★ 가 보인다(권한 없으면 읽기전용 표식 — 눌러도 무반응)
  const showSF = canShowShareAction(gen, mayFinalize);
  const used = useResolveUsage(resolveUsageKey(gen));
  const resolveTitle = used ? t("다빈치에서 사용 중") : "";
  const resolveMark = used && <img src={resolveLogo} alt={resolveTitle} draggable={false} />;
  const reviewAllowed = isMultiGrade ? bulkReviewAllowed ?? { unshared: false, shared: false, held: false, final: false } : {
    unshared: !!onReview && reviewTargets([gen], "unshared", () => mayFinalize).length > 0,
    shared: !!onReview && reviewTargets([gen], "shared", () => mayFinalize).length > 0,
    held: !!onReview && reviewTargets([gen], "held", () => mayFinalize).length > 0,
    final: !!onReview && reviewTargets([gen], "final", () => mayFinalize).length > 0,
  };
  const onReviewAction = (action: ReviewAction) => {
    setConfirmReview(false);
    if (!teamMenu) applyWorkspaceReview(gen, action, { onPublish, onUnpublish, onFinalize, onUnfinalize, onReview });
    else if (!reviewAllowed[action]) return;
    else if (isMultiGrade) onBulkReview?.(action);
    else onReview?.(gen, action);
  };

  const params = (gen.params || {}) as Record<string, unknown>;

  const previewName = gen.prompt.slice(0, 50) || "(제목 없음)";
  const openPreview = () => {
    if (asset)
      onPreview({
        url: asset.file_path,
        type: asset.type,
        name: previewName,
        genId: gen.id,
        thumb,
        // Share & Review 는 자기 칸(@team)에 '마지막으로 본' 을 남긴다 — Workspace('')와 따로.
        sceneId: tab === "team" ? TEAM_SCOPE : undefined,
      });
  };
  // 카드를 프롬프트로 드래그 → 그 프롬프트+옵션 재사용(SpotlightPrompt 드롭). gen id 만 실음.
  const onCardDragStart = (e: React.DragEvent) => {
    e.dataTransfer.setData(DRAG_TYPES.generation, gen.id);
    e.dataTransfer.effectAllowed = "copy";
    notifyGenerationDragStart(e.currentTarget); // 캔버스 폴더 창이면 창이 비켜 보드에 놓을 수 있다(lib/peekDragOut)
  };
  const onEnter = () => {
    const v = videoRef.current;
    // React 의 <video muted> 속성은 DOM 프로퍼티로 안 붙는 알려진 버그 → 재생 직전 명령형으로 무음 강제.
    // (소리는 더블클릭 크게보기(MediaPreview)에서만 나야 한다. 썸네일 호버는 무음.)
    if (v) {
      v.muted = true;
      v.play().catch(() => {});
    }
    // 코멘트가 있는 카드면 호버 시 미리 불러둔다 → 클릭하면 즉시 표시(체감 딜레이 제거).
    if (!readOnly && gen.comment_count) api.prefetchGenComments(gen.id);
  };
  const onLeave = () => {
    const v = videoRef.current;
    if (v) {
      v.pause();
      v.currentTime = 0;
    }
  };

  const sourceBadge = gen.is_source ? (
    <span className="source-badge" title="소스로 등록됨">
      @{gen.source_name || "source"}
    </span>
  ) : null;
  // 미디어가 있을 때만 하단 상태 라벨 — 미디어 없으면 placeholder가 이미 표시(중복 방지)
  //  제출 확인 필요인데 그림이 있으면(실데이터 0건이지만 코드상 가능 — Codex 묶음 검토) 그림은 가리지 않고 배지가 쪽지의 제목·결론을 말한다
  const recoveryText = isRecoveryRequired(gen) ? recoveryCardText(gen) : null;
  const statusPill =
    gen.status !== "done" && (!!thumb || (isVideo && !!asset)) ? (
      <span className={`status-pill status-${gen.status}` + (recoveryText ? " recovery" : stoppedByDelete ? " stopped" : "")} title={statusTitle}>
        {recoveryText ? (
          <>
            {recoveryText.title}
            {recoveryText.note && <span className="status-pill-note">{recoveryText.note}</span>}
          </>
        ) : stoppedByDelete ? t(DELETED_UNFINISHED_LABEL) : generationStatusLabelFor(gen.status, gen.error, gen.execution_phase)}
      </span>
    ) : null;
  // 이름표에 초점을 두고 누른 Enter·Space 는 격자의 단축키(크게 보기·선택)로 올라가지 않는다 — 격자가 preventDefault 하면
  // 단추의 기본 누름(=click)이 취소된다(코덱스 코드 리뷰). 그 밖의 키(방향키 등)는 종전대로 격자가 받는다.
  const stopActivationKeys = (e: React.KeyboardEvent) => {
    if (e.key === "Enter" || e.key === " ") e.stopPropagation();
  };
  // 폴더 이름표(그리드 카드 아래 변 가운데에 붙인 표, 2026-10-07 Jay) — 누르면 그 폴더의 생성물 창. 이름표의 클릭·더블클릭·휠클릭·끌기는
  // 카드의 선택·크게 보기·정보·끌어 담기로 번지지 않는다. 끌기는 이름표를 끌기 대상으로 만든 뒤 취소한다 —
  // 자식에서 시작한 끌기의 대상은 가장 가까운 draggable 조상(카드)이라, 이름표가 draggable 이어야 가로챌 수 있다.
  const folderLabel = !isList && (onOpenFolder || showFolder) ? folderChipLabel(gen.folder_path) : "";
  const folderChip = !folderLabel ? null : !onOpenFolder ? (
    // 표시만 — 누를 수 없고 클릭은 카드로 통과한다(캔버스 '생성 결과' 창)
    <span className="card-folder static">
      <span>{folderLabel}</span>
    </span>
  ) : (
    <button
      type="button"
      className="card-folder"
      draggable
      title={`${folderFullLabel(gen.project_name, gen.folder_path)} — 이 폴더의 생성물 보기`}
      onMouseDown={(e) => {
        e.stopPropagation();
        if (e.button === 1) e.preventDefault(); // 휠클릭 자동스크롤 방지
      }}
      onClick={(e) => {
        e.stopPropagation();
        onOpenFolder?.(gen);
      }}
      onDoubleClick={(e) => e.stopPropagation()}
      onKeyDown={stopActivationKeys}
      onAuxClick={(e) => {
        e.stopPropagation();
        e.preventDefault();
      }}
      onDragStart={(e) => {
        e.preventDefault();
        e.stopPropagation();
      }}
    >
      <span>{folderLabel}</span>
    </button>
  );
  // 폴더 창을 연 그 카드 — '방금 누른 카드'(Jay 2026-10-07). 본 목록에서 폴더 이름표가 있던 자리(아래 변 가운데)에 같은 모양으로
  // 붙는다. 창 안 격자에는 폴더 이름표가 없어 둘이 같이 뜨지 않는다. 테두리는 건드리지 않는다 — 테두리는 상태색(공유·보류·최종·선택)의 자리다.
  //  편집 탭이 연 창에서는 같은 자리에 타임라인 표가 온다(mark) — 지금 뷰어에 보이는 것만 라임, 나머지는 이름표의 옅은 모양.
  const hereMark = isList ? null
    : openedHere ? <span className="card-here">방금 누른 카드</span>
      : mark ? <span className={mark.lead ? "card-here" : "card-folder static"}><span data-short={mark.short}>{mark.label}</span></span>
        : null;
  const bottomLead = folderChip ?? hereMark;

  const origin = resultMark(gen);
  const draft = isDraftGeneration(gen) || isKtDraft(gen);
  const thumbBox = (
    <div
      className="card-thumb"
      // 리스트: 미디어 종횡비와 무관하게 행 높이를 꽉 채우는 정사각(에셋 리스트와 동일 — 이미지·영상 동일 크기)
      style={isList ? { aspectRatio: "1 / 1" } : undefined}
      title={readOnly ? t("클릭 = 선택 · 더블클릭 = 미리보기") : `${isList ? "클릭 = 미리보기" : "클릭 = 선택 · 더블클릭 = 미리보기"} · 휠클릭 = ${wheelMenu ? "넣을 트랙" : "정보"}`
        // 우클릭 = 그 카드가 속한 폴더의 창(격자가 듣는다 — ThumbnailGrid.onGridContextMenu). 폴더에 속하고 창을 열 수 있을 때만 알린다
        + (onOpenFolder && gen.folder_path ? " · 우클릭 = 폴더" : "")}
      onMouseEnter={onEnter}
      onMouseLeave={onLeave}
      onClick={isList && !readOnly ? openPreview : undefined}
      onMouseDown={(e) => {
        if (e.button === 1) e.preventDefault(); // 휠클릭 자동스크롤 방지
      }}
      onAuxClick={readOnly ? undefined : (e) => {
        if (e.button === 1) {
          e.preventDefault();
          onInfo({ kind: "generation", gen, x: e.clientX, y: e.clientY });
        }
      }}
    >
      <MediaThumbnail
        thumb={thumb}
        isVideo={isVideo}
        isAudio={asset?.type === "audio"}
        src={asset?.file_path}
        alt=""
        videoRef={videoRef}
        onLoad={isKtResult(asset?.file_path) ? () => ktPreviewLoaded(asset?.file_path) : undefined}
        onError={() => isKtResult(asset?.file_path) ? void checkKtPreview(asset!.file_path) : setBroken(true)}
        fallback={
          <div
            className={`thumb-placeholder status-${gen.status}` + (isRecoveryRequired(gen) ? " recovery" : stoppedByDelete ? " stopped" : "")}
            title={statusTitle}
          >
            {isRecoveryRequired(gen) ? (
              // 제출 확인 필요 — 생성 중 로고·실패 ⚠ 대신 멈춘 확인 쪽지(Jay 2026-11-26 시안 A)
              <RecoveryMemo gen={gen} />
            ) : stoppedByDelete ? (
              // 지운 카드 — 캔버스의 지운 생성물과 같은 '지운 그림' 아이콘, 움직임 없음
              <span className="thumb-stopped">
                <ImageOffIcon />
                <span>{t(DELETED_UNFINISHED_LABEL)}</span>
              </span>
            ) : gen.status === "running" || gen.status === "pending" ? (
              // 로고 아래에 캔버스 카드와 같은 단계 문구를 함께 보여준다(2026-09-15 Jay).
              // 더 자세한 것(힉스필드 상태·마지막/다음 확인·오류)은 위 title 툴팁과 정보창에 있다.
              <GenerationPending gen={gen} />
            ) : (
              generationStatusLabelFor(gen.status, gen.error, gen.execution_phase)
            )}
          </div>
        }
      />
      {broken && gen.status === "done" && tab === "team" && asset?.file_path
        && !/^(https?:|asset-sync:)/.test(asset.file_path) && !/^https?:/.test(asset.source_url ?? "") ? (
        // 공유 탭의 로컬 주소 = 작성자 PC 에 있는 파일 — 서버로 올라오면 목록이 새 주소를 받아 저절로 보인다. 원격 원본이 있는 카드는 대기가 아니다
        <div
          className="thumb-broken thumb-waiting"
          title={t("작성자 PC 에서 파일을 보내는 중입니다. 올라오면 저절로 보입니다. 오래 안 보이면 작성자에게 알려 주세요.")}
        >
          <svg className="thumb-broken-ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M7 18a4.5 4.5 0 0 1-.6-8.96A5.5 5.5 0 0 1 17 8.5a4 4 0 0 1 0 9.5" />
            <path d="M12 12v8M9 15l3-3 3 3" />
          </svg>
          <span className="thumb-broken-label">{t("전송 대기")}</span>
        </div>
      ) : broken && gen.status === "done" && (
        <div
          className="thumb-broken"
          title="원본 미디어를 불러올 수 없습니다 — 힉스필드에서 삭제됐을 수 있어요. 설정의 'HF 삭제물 체크'로 정리하세요."
        >
          <span className="thumb-broken-ic">⚠</span>
          <span className="thumb-broken-label">{t("원본 없음")}</span>
        </div>
      )}

      {isKtResult(kt.path) && <KtResultMark path={kt.path} statusOnly />}
      <ResultMark origin={origin} pending={isKtResult(kt.path)} />
      {!bottomLead && sourceBadge}
      {gen.invalid_input_result && (
        <span
          className="invalid-input-badge"
          title="입력 레퍼런스 검증에 실패한 결과입니다. 원래 카드에는 자동으로 붙지 않았습니다."
        >
          입력 검증 실패
        </span>
      )}
      {/* Draft 생성물(Jay 10-22) — 캔버스 카드와 같은 라임 알약. 남의 카드는 작성자 배지 아래. 목록 보기는 썸네일이 작아 뺀다. */}
      {!isList && draft && (
        <span className={"linb-draft" + (gen.is_mine ? "" : " below-creator")}>Draft</span>
      )}
      {/* 업스케일 결과(Jay 11-20 시안 v3) — Draft 와 같은 자리·모양의 알약에 '⤢ 4K'. 왼쪽 위는 S·T·C 단추 자리라 비켰다 */}
      {!isList && !draft && upscaleBadge(gen.model, gen.params) && (
        <span className={"linb-draft linb-upscale" + (gen.is_mine ? "" : " below-creator")} title="업스케일 결과">
          ⤢ {upscaleBadge(gen.model, gen.params)}
        </span>
      )}
      {/* 다른 작업자가 만든 결과물 — 카드 우측 상단 뱃지(상시 표시). */}
      {!gen.is_mine && (
        <span
          className="creator-badge"
          title={`다른 작업자가 생성: ${gen.creator_name || gen.creator_uid || ""}`}
        >
          👤 {gen.creator_name || "팀원"}
        </span>
      )}
      {/* 좌상단 액션 — S(공유/최종)·C(코멘트). 비활성=호버 시에만 보임.
          S: 본인 카드는 공유/최종 토글, 최종 권한자(PM·supervisor/admin)는 남의 공유본도 최종 지정.
          ★: 최종(골드)이면 누구에게나 표시. C: 미확인 코멘트가 있으면 항상 떠 있다가 확인하면 숨김. */}
      <div className="card-tl">
        {(!showSF || readOnly) && resolveMark && <span className="card-sf card-resolve" title={resolveTitle}>{resolveMark}</span>}
        {readOnly && (gen.is_final || gen.shared) && (
          <span className={"card-sf on" + (gen.is_final ? " final" : gen.is_held ? " held" : "")}
            title={t(gen.is_final ? "최종(골드)" : gen.is_held ? "보류" : "팀 공유됨")}>
            {gen.is_final ? <FinalStar /> : gen.is_held ? "R" : "S"}
          </span>
        )}
        {readOnly && gen.comment_count > 0 && (
          <span className={"card-cm " + (gen.has_unread ? "alert" : "on")}
            title={t("코멘트 {count}개").replace("{count}", String(gen.comment_count))}>{gen.comment_count}</span>
        )}
        {!readOnly && showSF && (
          <button
            ref={sButtonRef}
            className={"card-sf" + (gen.shared && !used ? " on" : "") + (gen.is_final ? " final" : gen.is_held ? " held" : used ? " card-resolve" : "")}
            title={used ? resolveTitle : t(canOpenMenu ? "클릭하여 공유 상태 변경" : gen.is_final ? "최종(골드)" : gen.is_held ? "보류" : "팀 공유됨")}
            onMouseDown={(e) => e.stopPropagation()}
            onClick={(e) => {
              e.stopPropagation();
              onSClick(e.detail);
            }}
            onDoubleClick={(e) => {
              e.stopPropagation();
              onSDouble();
            }}
          >
            {gen.is_final ? <FinalStar /> : resolveMark || "S"}
          </button>
        )}
        {!readOnly && <button
          className={"card-cm" + (gen.tags.length ? " on" : "")}
          title={
            gen.tags.length
              ? `태그: ${gen.tags.join(", ")} · 클릭=태그 편집 (#)`
              : "태그 입력 (#)"
          }
          onMouseDown={(e) => e.stopPropagation()}
          onClick={(e) => {
            e.stopPropagation();
            onRequestEdit(gen, "tag");
          }}
        >
          T
        </button>}
        {!readOnly && <button
          className={"card-cm" + (gen.has_unread ? " alert" : "")}
          title={
            gen.has_unread
              ? `새 코멘트 · 총 ${gen.comment_count}개 (열어서 확인)`
              : gen.comment_count
                ? `코멘트 ${gen.comment_count}개 (c)`
                : "코멘트 스레드 열기 (c)"
          }
          onMouseDown={(e) => e.stopPropagation()}
          onClick={(e) => {
            e.stopPropagation();
            onOpenComments(gen);
          }}
        >
          C
        </button>}
      </div>
      {/* 좌상단 그립(S 버튼 밑) — 클릭 또는 끌어내려 프롬프트 재사용(불러오기). 레퍼런스로 쓰려면 @ 버튼. */}
      {!readOnly && <span
        className="card-drag-grip"
        draggable
        title="클릭 또는 끌어내려 프롬프트 재사용(프롬프트·옵션 불러오기) · 레퍼런스로는 @ 버튼"
        onMouseDown={(e) => e.stopPropagation()}
        onClick={(e) => {
          e.stopPropagation();
          dispatchAppEvent(APP_EVENTS.reusePrompt, gen.id); // 클릭만으로도 재사용
        }}
        onDragStart={(e) => {
          e.stopPropagation();
          e.dataTransfer.setData(DRAG_TYPES.generation, gen.id);
          e.dataTransfer.effectAllowed = "copy";
          notifyGenerationDragStart(e.currentTarget);
        }}
      >
        ⠿
      </span>}
      {/* 가계(히스토리)는 좌상단 뱃지 대신 호버 오버레이의 '가계 보기' 버튼(공유 자리)으로 연다. */}
      {(isVideo || asset?.type === "audio") && <span className="play-badge">▶</span>}
      {/* 마지막으로 크게 열어본 결과 — .card-thumb(position:relative) 기준 가운데. 오버레이 밖 독립 요소. */}
      {lastViewed && <LastViewedBadge />}
      {/* 아래 — 이름표('방금 누른 카드' 표시도 같은 자리)가 있으면 다른 배지(소스·상태)와 한 묶음으로 쌓는다: 이름표가 맨 아래
          (카드 아래 변에 붙는다)·가운데, 배지는 그 위 왼쪽. 없으면 종전 그대로. */}
      {bottomLead ? (
        <div className={origin ? `card-bottom with-${origin}` : "card-bottom"}>
          {sourceBadge}
          {statusPill}
          {bottomLead}
        </div>
      ) : (
        statusPill
      )}

      <GenerationThumbOverlay
        readOnly={readOnly}
        asset={asset}
        gen={gen}
        isList={isList}
        myCreatorUid={myCreatorUid}
        selected={selected}
        tab={tab}
        onInfo={onInfo}
        onImport={onImport}
        onRegenerate={onRegenerate}
        onRestore={onRestore}
        onShowHistory={onShowHistory}
        onToggleSelect={onToggleSelect}
      />
    </div>
  );

  // 하단 영역: 모든 버튼(S·T·C)·작업자 표시가 카드 위(좌상단 card-tl / 우상단 creator-badge)로 이전됨.
  //  → 평소엔 하단 바를 두지 않고, (1) 소스/태그 인라인 편집 중이거나 (2) r/g/b 컬러가 있을 때만 표시.
  //  편집 중 = 입력 바, 컬러만 = 얇은 컬러 마커 스트립(그리드). 리스트는 자체 list-color-bar 가 색 담당.
  const statusBar = (
    <GenerationCardStatusBar
      gen={gen}
      isList={isList}
      selected={selected}
      editingField={readOnly ? null : editingField}
      selectedCount={selectedCount}
      tagEditing={!readOnly && tagEditing}
      tagGlobalMode={tagGlobalMode}
      autoTagOptions={autoTagOptions}
      onSetSource={onSetSource}
      onSetTags={onSetTags}
      onSetAutoTags={onSetAutoTags}
      onBulkAddTags={onBulkAddTags}
      onBulkRemoveTags={onBulkRemoveTags}
      onBulkAddAutoTags={onBulkAddAutoTags}
      onBulkRemoveAutoTags={onBulkRemoveAutoTags}
      onGlobalModeChange={onGlobalModeChange}
      onWorkspaceCommand={onWorkspaceCommand}
      onEditDone={onEditDone}
    />
  );

  // 공유/최종 선택 — S 옆에 뜨는 창(보드 노드와 같은 창). 공유 탭 여러 장만 카드를 덮는 창.
  const cardConfirm = !readOnly && confirmReview && (bulkMenu ? (
    <GenerationReviewOverlay state={reviewState(gen)} count={selectedCount}
      allowed={reviewAllowed} onAction={onReviewAction} onCancel={() => setConfirmReview(false)} />
  ) : (
    <ReviewPicker anchorRef={sButtonRef} state={reviewState(gen)} options={teamMenu ? undefined : workspaceReviewOptions(gen)}
      allowed={teamMenu ? reviewAllowed : workspaceReviewAllowed(mayFinalize)}
      onAction={onReviewAction} onCancel={() => setConfirmReview(false)} />
  ));

  // ── 리스트 모드 ──
  if (isList) {
    const { resolution, duration, aspect } = generationListMeta(params);
    const ref = gen.references[0];
    const rawRefThumb = ref?.thumbnail_path || ref?.file_path;
    const refThumb = thumbUrl(rawRefThumb, 256);
    // 프롬프트의 @소스 토큰을 레퍼런스 썸네일 칩으로 치환(InfoPopup 과 동일 로직)
    const promptHasInlineRefs = hasInlinePromptRefs(gen.display_prompt, gen.references);

    return (
      <div
        className={
          "card list" +
          (fill ? "" : " contain") +
          (dimmed ? " folder-dim" : "") +
          (selected ? " selected" : "") +
          (picking ? " s-picking" : "") +
          (resolveHighlighted ? " resolve-highlighted" : "") +
          (gen.is_final ? " final" : "") +
          (stateClass ? " st-" + stateClass : "") +
          (stateGlow && stateClass && !failed ? " state-new" : "") +
          (fresh ? " fresh" : "") +
          (gen.deleted && dimDeleted ? " deleted" : "")
        }
        draggable={!readOnly}
        onDragStart={readOnly ? undefined : onCardDragStart}
        // 카드 클릭 = '새로 들어옴' 확인 — 글로우·사이드바 +N 이 이 항목만 꺼진다(캡처라 내부 버튼도 포함).
        // ★탭 무관: 내 생성물은 작업 공간에도 같은 카드가 보이므로, 어디서 클릭하든 확인돼야
        //   팀 탭 배지와 어긋나지 않는다. 새것이 아니면 ackTeamFresh 가 no-op(기록 안 쌓임).
        onMouseDownCapture={readOnly ? undefined : () => ackTeamFresh(gen)}
      >
        <div className="card-clip">
        {cardConfirm}
        {thumbBox}
        {gen.color && <div className="list-color-bar" style={{ background: gen.color }} />}
        <div className="card-detail">
          <div className="cd-model">
            <ModelIcon />
            {modelName(gen.model, gen.params)}
            {/* 목록 보기에는 카드 아래 변의 표가 없다 — 편집 탭의 표(mark)는 모델 이름 옆에 글로 적는다 */}
            {mark && <span className={"cd-mark" + (mark.lead ? " lead" : "")}>{mark.label}</span>}
          </div>
          {promptHasInlineRefs && !readOnly ? (
            // 프롬프트의 @소스 자리를 실제 레퍼런스 썸네일로 인라인 표시(어떤 이미지가 어디 들어갔는지)
            <div className="cd-prompt cd-prompt-rich" title={gen.display_prompt || gen.prompt}>
              <InlinePromptRefs
                displayPrompt={gen.display_prompt}
                prompt={gen.prompt}
                references={gen.references}
                onPreview={onPreview}
                className="cd-prompt-inline"
                stopPropagation
              />
            </div>
          ) : (
            <>
              <div className="cd-prompt" title={gen.display_prompt || gen.prompt}>
                {gen.display_prompt || gen.prompt || "(프롬프트 없음)"}
              </div>
              {refThumb && (
                <div className="cd-refs">
                  <img src={refThumb} className="cd-ref-thumb" title={ref?.role || "레퍼런스"} alt="reference" />
                </div>
              )}
            </>
          )}
          <div className="cd-meta">
            {resolution && (
              <span className="cd-chip">
                <GemIcon /> {resolution}
              </span>
            )}
            {duration && (
              <span className="cd-chip">
                <ClockIcon /> {duration}
              </span>
            )}
            {aspect && (
              <span className="cd-chip">
                <FrameIcon /> {aspect}
              </span>
            )}
          </div>
          <div className="cd-foot">
            <span className="cd-date">{formatGenerationDate(gen.created_at)}</span>
            {(gen.project_name || gen.folder_path) &&
              (onOpenFolder && gen.folder_path ? (
                <button
                  type="button"
                  className="cd-folder cd-folder-btn"
                  title={`${[gen.project_name, gen.folder_path].filter(Boolean).join(" › ")} — 이 폴더의 생성물 보기`}
                  onMouseDown={(e) => e.stopPropagation()}
                  onClick={(e) => {
                    e.stopPropagation();
                    onOpenFolder(gen);
                  }}
                  onDoubleClick={(e) => e.stopPropagation()}
                  onKeyDown={stopActivationKeys}
                >
                  📁 {[gen.project_name, gen.folder_path].filter(Boolean).join(" › ")}
                </button>
              ) : (
                <span
                  className="cd-folder"
                  title={[gen.project_name, gen.folder_path].filter(Boolean).join(" › ")}
                >
                  📁 {[gen.project_name, gen.folder_path].filter(Boolean).join(" › ")}
                </span>
              ))}
          </div>
          {statusBar}
        </div>
        </div>
      </div>
    );
  }

  // ── 그리드 모드 ── 정사각 썸네일 + 하단 컬러/S·T·C 바(에셋 파트와 동일). 액션은 호버 오버레이.
  // comfy 실행 중 임시 카드(프론트 전용) — 완전 비인터랙티브(드래그·오버레이·선택·액션 없음)로 렌더해
  //  가짜 id 가 삭제/배정/태그 등 어떤 API 로도 흘러가지 않게 한다. Comfy 로고로 '지금 comfy 생성중' 표시.
  if (gen._comfyPending || gen._ktPending) {
    return (
      <div className={"card card-grid" + (fill ? "" : " contain")}>
        <div className="card-clip">
        <div className="card-thumb">
          <div className="thumb-placeholder status-running">
            <span className="gen-generating gen-comfy-pending">
              <img src={gen._ktPending ? ktLogo : comfyLogo} alt={gen._ktPending ? "KT" : "Comfy"} className="gen-comfy-logo" />
              <span className="gen-generating-label">{t(gen._ktPending ?? "생성 중")}</span>
            </span>
          </div>
        </div>
        </div>
      </div>
    );
  }
  return (
    <div
      className={
        "card card-grid" +
        (fill ? "" : " contain") +
        (dimmed ? " folder-dim" : "") +
        (selected ? " selected" : "") +
        (picking ? " s-picking" : "") +
        (resolveHighlighted ? " resolve-highlighted" : "") +
        (gen.is_final ? " final" : "") +
        (stateClass ? " st-" + stateClass : "") +
        (stateGlow && stateClass && !failed ? " state-new" : "") +
        (fresh ? " fresh" : "") +
        (gen.deleted && dimDeleted ? " deleted" : "")
      }
      draggable={!readOnly}
      onDragStart={readOnly ? undefined : onCardDragStart}
      // 카드 클릭 = '새로 들어옴' 확인 — 글로우·사이드바 +N 이 이 항목만 꺼진다(캡처라 내부 버튼도 포함).
      // ★탭 무관: 내 생성물은 작업 공간에도 같은 카드가 보이므로, 어디서 클릭하든 확인돼야
      //   팀 탭 배지와 어긋나지 않는다. 새것이 아니면 ackTeamFresh 가 no-op(기록 안 쌓임).
      onMouseDownCapture={readOnly ? undefined : () => ackTeamFresh(gen)}
    >
      <div className="card-clip">
      {cardConfirm}
      {thumbBox}
      {statusBar}
      </div>
    </div>
  );
}

// (모델 표시명은 lib/modelCatalog 의 공유 헬퍼로 일원화 — 카드·비교·정보팝업이 같은 이름을 쓴다)

// React.memo — 콜백을 ThumbnailGrid 가 안정 참조로 넘기므로(props 스프레드 제거), 선택/포커스/편집
// 등 '다른 카드' 상태 변경 때 이 카드의 props(gen·selected·editingField…)가 안 바뀌면 재렌더를
// 건너뛴다. gen 객체가 새로 오면(reload) 재렌더되는 건 정상(데이터 변경).
export const GenerationCard = memo(GenerationCardImpl);
