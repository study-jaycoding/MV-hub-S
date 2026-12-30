import { SceneNodeIcon } from "../SceneNodeIcon";
// 생성 카드 본문 — SceneBoard 렌더 분할(R2, catch-all else 분기). 셸은 부모 소유, Fragment 만 반환.
//  HistoryBoardNode 는 memo 컴포넌트라 그 props 는 원래 값(안정 참조)을 hist 번들로 받아 '개별로' 풀어
//  전달한다 — 번들 객체 자체는 매 렌더 새로 만들어져도 HBN 이 받는 각 prop 참조는 이전과 동일해 memo 유지.
import type React from "react";
import { memo, useCallback } from "react";
import type { CanvasGenerationTarget } from "../../../lib/canvasGenerationRecovery";
import type { SceneCard, SceneEdgeRole, ScenePortLane } from "../../../lib/scenes";
import { cardBatch, variantBadgeText } from "../../../lib/scenes";
import type { Generation, InfoTarget, PreviewTarget } from "../../../types";
import type { WorkspaceCommandOperation, WorkspaceCommandTarget } from "../../../lib/workspaceCommand";
import { generationIssueFor, generationStatusLabelFor, generationStatusTitle, isRecoveryRequired } from "../../../lib/generationDisplay";
import { folderChipLabel } from "../../../lib/folderLabel";
import { useT } from "../../../lib/i18n";
import { HistoryBoardNode, type HistoryBoardNodeActions } from "../../history/HistoryBoardNode";
import { RecoveryMemo } from "../../generation/RecoveryMemo";
import { ImageOffIcon, ResultStackIcon, StepIcon } from "../../common/ViewIcons";
import { RefOverLine } from "../../common/RefOverLine";
import type { RefCountItem } from "../../../lib/spotlightPromptConfig";
import { LastViewedBadge } from "../LastViewedBadge";
import { TagEditor } from "../../TagEditor";
import higgsfieldLogo from "../../../assets/higgsfield-logo.svg";

// HistoryBoardNode 전달분 — SceneBoard 의 안정 참조들(필터·핸들러). 새 값 도입 금지(참조 그대로 통과).
export type HistPass = {
  disabledIds: Set<string>;
  typeFilter: React.ComponentProps<typeof HistoryBoardNode>["typeFilter"];
  colorFilter: React.ComponentProps<typeof HistoryBoardNode>["colorFilter"];
  tagFilter: React.ComponentProps<typeof HistoryBoardNode>["tagFilter"];
  sharedOnly: React.ComponentProps<typeof HistoryBoardNode>["sharedOnly"];
  reviewFilter?: React.ComponentProps<typeof HistoryBoardNode>["reviewFilter"];
  resolveKeys?: ReadonlySet<string>;
  commentOnly: React.ComponentProps<typeof HistoryBoardNode>["commentOnly"];
  finalOnly: React.ComponentProps<typeof HistoryBoardNode>["finalOnly"];
  hideFailed?: boolean; // 필터 단추 창 Hide failed — 이 카드의 실패 칸만 흐리게(완료 노드 HBN 은 실패가 아니라 넘기지 않는다)
  folderSel: React.ComponentProps<typeof HistoryBoardNode>["folderSel"];
  sConfirm: { id: string } | null;
  // 참조 그대로 통과. boolean 계산은 각 카드에서 — HBN은 primitive만 받아 memo를 유지한다.
  canFinalize?: (g: Generation) => boolean;
  onSClick: HistoryBoardNodeActions["onSClick"];
  onSConfirmYes: HistoryBoardNodeActions["onSConfirmYes"];
  onSConfirmNo: HistoryBoardNodeActions["onSConfirmNo"];
  onInfo?: (t: InfoTarget) => void;
  onRegenerate?: (gen: Generation, target?: CanvasGenerationTarget) => void;
  onTag?: (gen: Generation, cardId: string) => void;
  onOpenComments?: HistoryBoardNodeActions["onOpenComments"];
  onOpenFolder?: HistoryBoardNodeActions["onOpenFolder"]; // 이름표가 붙은 카드의 우클릭 = 폴더 보기 창
  onItemMenu?: (g: Generation, x: number, y: number, button: number, cardId: string) => void; // 이름표 없는 카드의 우클릭 = 메뉴(Jay 12-14)
};

// 받은 값이 같은가 — 묶음(hist·actions·tagEdit)은 보드가 그릴 때마다 새 객체로 만들어 넘기므로 정체성이 아니라 **안의 값**을 한 겹
//  견준다. 그 밖의 값과 묶음 안의 값은 정체성으로 본다: 하나라도 다르면 다시 그린다(함수가 바뀐 것도 — 낡은 함수를 쥐지 않는다).
const BUNDLES: ReadonlySet<string> = new Set(["hist", "actions", "tagEdit"]);
function sameValues(a: Record<string, unknown>, b: Record<string, unknown>, bundles?: ReadonlySet<string>): boolean {
  const keys = Object.keys(a);
  if (keys.length !== Object.keys(b).length) return false;
  return keys.every(
    (key) =>
      Object.is(a[key], b[key]) ||
      (!!bundles?.has(key) && !!a[key] && !!b[key] && sameValues(a[key] as Record<string, unknown>, b[key] as Record<string, unknown>)),
  );
}

type GenerationCardView = {
  sceneId?: string;
  card: SceneCard;
  g: Generation | null;
  variantCount: number; // 결과 수 배지에 띄울 수, 0 = 배지 없음(scenes.variantBadgeCount — 휴지통 결과는 뺌, SceneBoard 가 셈)
  showNode: boolean;
  waiting: boolean; // 상류 comfy 실행 중 — '생성중(회색)' 최우선 표시
  genMissing: boolean; // 바인딩된 생성물이 외부에서 삭제됨(missingIds)
  genKnown?: boolean; // 그 생성물의 답(캐시·조회)을 한 번이라도 받았다 — 아직이면 '생성 중' 로고 대신 빈 바탕(씬을 바꾼 직후 — 70회차)
  width: number;
  height: number;
  fill: boolean;
  getNodePreview: (cardId: string) => (p: PreviewTarget) => void;
  lastViewed?: boolean; // 이 씬에서 마지막으로 크게 열어본 카드인가
};
/** 읽기 형태가 받는 표시값 — 필터·폴더(흐리게)와 정보 창(읽기)뿐, 공유·태그·재생성·코멘트 같은 변경은 없다 */
export type ReadHistPass = Pick<HistPass, "disabledIds" | "typeFilter" | "colorFilter" | "tagFilter" | "sharedOnly" | "reviewFilter" | "resolveKeys" | "commentOnly" | "finalOnly" | "hideFailed" | "folderSel" | "onInfo">;

// memo — 받은 값이 그대로면 다시 그리지 않는다(보드는 카드를 끄는 걸음마다 통째로 다시 그려진다 — ReferenceCard 의 주석 참고).
//  읽기 형태(mode "read") — GPU 보기 모드의 덧판·숨은 측정 칸. 결과 미리보기·정보만(포트·Generate·태그·결과 창 단추 없음).
export const GenerationCard = memo(function GenerationCard(props: GenerationCardEditProps | (GenerationCardView & { mode: "read"; hist: ReadHistPass })) {
  const { card, g, variantCount, showNode, waiting, genMissing, genKnown = true, width, height, fill, getNodePreview, lastViewed, hist } = props;
  const edit = props.mode === "read" ? null : props;
  return <GenerationCardBody sceneId={props.sceneId} {...{ card, g, variantCount, showNode, waiting, genMissing, genKnown, width, height, fill, getNodePreview, lastViewed, hist, edit }} />;
}, (prev, next) => sameValues(prev as unknown as Record<string, unknown>, next as unknown as Record<string, unknown>, BUNDLES));

type GenerationCardEditProps = GenerationCardView & {
  mode?: "edit";
  sel: boolean;
  selectedOnly: boolean; // 이 카드 '하나만' 선택됨 — Generate 툴바 노출 조건
  refOver?: readonly RefCountItem[] | null; // 레퍼런스가 이어진 모델 노드의 한도를 넘었을 때만(SceneBoard 가 고른 카드 하나만 센다) — 막대 밑 한 줄
  laneDelta: (lane: ScenePortLane, card: SceneCard) => number; // 카드별 레인 목록·높이로 대칭 배치(SceneBoard 소유)
  hist: HistPass;
  actions: {
    setCardMenu: (cardId: string | null) => void;
    setCardBatch: (cardId: string, n: number) => void;
    orchestrateGenerate: (genId: string) => Promise<void>;
    showGenerateBar: boolean; // onGenerateCard prop 존재 여부
    onRecover?: (cardId: string) => void;
    onOutPortDown: (e: React.MouseEvent, cardId: string) => void;
    onResizeDown: (e: React.MouseEvent, cardId: string) => void;
  };
  tagEdit: {
    active: boolean; // 이 카드가 태그 편집 대상(onSetTags 존재 포함)
    hasAutoTags: boolean; // onSetAutoTags 존재 — 전역 태그 편집 허용
    autoTagOptions: string[];
    applyCardTags: (gen: Generation, next: string[]) => void;
    applyCardAutoTags: (gen: Generation, next: string[]) => void;
    applyCardWorkspace?: (
      gen: Generation,
      operation: WorkspaceCommandOperation,
      workspace: WorkspaceCommandTarget,
    ) => Promise<boolean>; // ## 모드 #+/#- — 라이브러리 카드와 동일한 워크스페이스 변경
    close: () => void;
  };
};

// 본문 — 편집 형태(edit 있음)와 읽기 형태(edit null)가 같이 쓴다. 읽기 형태엔 변경 단추·포트·창을 그리지 않는다.
function GenerationCardBody({
  sceneId, card, g, variantCount, showNode, waiting, genMissing, genKnown, width, height, fill, getNodePreview, lastViewed, hist, edit,
}: GenerationCardView & { genKnown: boolean; hist: HistPass | ReadHistPass; edit: GenerationCardEditProps | null }) {
  // 언어를 바꾼 즉시 상태 문구가 다시 그려지도록 구독한다(번역 자체는 generationDisplay).
  const t = useT();
  const sel = edit?.sel ?? false;
  const info = hist.onInfo, menu = edit?.hist.onItemMenu;
  const regenerate = edit?.hist.onRegenerate, tag = edit?.hist.onTag;
  const onRegenerate = useCallback((gen: Generation) =>
    regenerate?.(gen, sceneId ? { sceneId, cardId: card.id } : undefined), [regenerate, sceneId, card.id]);
  const onTag = useCallback((gen: Generation) => tag?.(gen, card.id), [tag, card.id]);
  const onInfo = useCallback((target: InfoTarget) => info?.(sceneId && target.kind === "generation"
    ? { ...target, sceneId, cardId: card.id } : target), [info, sceneId, card.id]);
  const onItemMenu = useCallback((gen: Generation, x: number, y: number, button: number) =>
    menu?.(gen, x, y, button, card.id), [menu, card.id]);
  return (
    <>
      <div className="scene-card-hd scene-card-hd-float scene-node-icon-label" role="img" aria-label="New"><SceneNodeIcon kind="generation" size={22} /></div>
      {waiting ? (
        // 상류 comfy 가 도는 중 — 완료 결과(HistoryBoardNode)보다 '생성중(회색)'을 최우선으로 덮어
        //  이 노드 전체가 생성 진행 중임을 바로 보인다(컨피 완료 → 실제 생성잡 → 아래 Generating).
        <div className="scene-card-inner">
          <div className="scene-card-genbody status-pending scene-genloading">
            <span className="gen-generating">
              <img src={higgsfieldLogo} alt="Higgsfield" className="scene-genloading-logo" draggable={false} />
            </span>
          </div>
        </div>
      ) : showNode && g && !edit ? (
        // 읽기 형태 — 같은 노드의 읽기 갈래(정보·미리보기만)
        <HistoryBoardNode
          mode="read"
          generation={g}
          x={0}
          y={0}
          width={width}
          height={height}
          isRoot={false}
          isSelected={false}
          onLine={false}
          offLine={false}
          fill={fill}
          disabled={hist.disabledIds.has(g.id)}
          typeFilter={hist.typeFilter}
          colorFilter={hist.colorFilter}
          tagFilter={hist.tagFilter}
          sharedOnly={hist.sharedOnly}
          reviewFilter={hist.reviewFilter}
          resolveKeys={hist.resolveKeys}
          commentOnly={hist.commentOnly}
          finalOnly={hist.finalOnly}
          folderSel={hist.folderSel}
          onPreview={getNodePreview(card.id)}
          onInfo={onInfo}
          folderChip={genMissing || g.deleted ? undefined : folderChipLabel(g.folder_path)}
        />
      ) : showNode && g && edit ? (
        // 완료 결과 → 히스토리 카드(HistoryBoardNode) 그대로 — 캡션·오버레이(S/ⓘ/⠿/⤓/@/↻) 전부.
        <HistoryBoardNode
          generation={g}
          x={0}
          y={0}
          width={width}
          height={height}
          isRoot={false}
          isSelected={sel}
          onLine={false}
          offLine={false}
          fill={fill}
          disabled={hist.disabledIds.has(g.id)}
          typeFilter={hist.typeFilter}
          colorFilter={hist.colorFilter}
          tagFilter={hist.tagFilter}
          sharedOnly={hist.sharedOnly}
          reviewFilter={hist.reviewFilter}
          resolveKeys={hist.resolveKeys}
          commentOnly={hist.commentOnly}
          finalOnly={hist.finalOnly}
          folderSel={hist.folderSel}
          sConfirm={edit.hist.sConfirm?.id === g.id ? edit.hist.sConfirm : null}
          mayFinalize={edit.hist.canFinalize ? edit.hist.canFinalize(g) : true}
          onSClick={edit.hist.onSClick}
          onSConfirmYes={edit.hist.onSConfirmYes}
          onSConfirmNo={edit.hist.onSConfirmNo}
          onPreview={getNodePreview(card.id)}
          onInfo={onInfo}
          onRegenerate={onRegenerate}
          onTag={tag ? onTag : undefined}
          onOpenComments={edit.hist.onOpenComments}
          // 폴더 이름표(Jay 14A, 2026-10-15) — 라이브러리 카드와 같은 글자. 지운 생성물에는 안 단다(휴지통에 안 다는 것과 같이)
          folderChip={genMissing || g.deleted ? undefined : folderChipLabel(g.folder_path)}
          onOpenFolder={edit.hist.onOpenFolder}
          onItemMenu={genMissing || g.deleted || !menu ? undefined : onItemMenu}
        />
      ) : (
        <div className="scene-card-inner">
          {card.genId ? (
            genMissing ? (
              // 외부에서 삭제(휴지통)된 생성물 — 무한 'Generating' 대신 명시. 글자 대신 지운 그림 아이콘(Jay 2026-10-30), 뜻은 설명·화면 읽기 이름으로.
              <div className="scene-card-genbody scene-gendeleted" title={t("삭제됨")} role="img" aria-label={t("삭제됨")}>
                <ImageOffIcon />
              </div>
            ) : g && isRecoveryRequired(g) ? (
              // 제출 확인 필요 — 생성 중 로고·실패 ⚠ 대신 확인 쪽지(라이브러리 카드와 같은 조각, Jay 2026-11-26).
              //  Hide failed 의 뜻은 그대로 — 실패로 끝난 것만 흐린다. 정보는 실패 칸처럼 휠클릭.
              <div
                className={"scene-card-genbody scene-genrecovery" + (String(g.status) === "failed" && hist.hideFailed ? " dimmed" : "")}
                title={generationStatusTitle(g.status, g.error, g.execution_phase, g.provider_status, g.last_checked_at, g.next_check_at)}
                onMouseDown={(e) => e.button === 1 && e.preventDefault()} // 휠클릭 자동스크롤 방지
                onAuxClick={(e) => {
                  if (e.button === 1 && hist.onInfo) {
                    e.preventDefault();
                    onInfo({ kind: "generation", gen: g, x: e.clientX, y: e.clientY });
                  }
                }}
              >
                <RecoveryMemo gen={g} compact />
              </div>
            ) : String(g?.status) === "failed" || String(g?.status) === "nsfw" || String(g?.status) === "error" ? (
              // 실패·NSFW 차단 — 라이브러리(My Work) 그리드와 동일한 경고 비주얼(빨강+⚠+라벨).
              //  생성 정보는 done 카드와 동일하게 '미들클릭'으로 연다(별도 ⓘ 배지 없음).
              (() => {
                const st = String(g?.status) === "error" ? "failed" : String(g?.status);
                return (
                  <div
                    className={"scene-card-genbody scene-genfail status-" + st + (hist.hideFailed ? " dimmed" : "")}
                    title={g ? (
                      // 원인을 분류한 때는 첫 줄이 '문제: 설명' — 못 한 때는 보이는 상태 글을 첫 줄로(설명 창의 빨간 상태 줄)
                      (generationIssueFor(st, g.error, g.execution_phase) ? "" : generationStatusLabelFor(st, g.error, g.execution_phase) + "\n") +
                      (generationStatusTitle(st, g.error, g.execution_phase, g.provider_status, g.last_checked_at, g.next_check_at) ?? "")
                    ).trim() : undefined}
                    data-tip-tone="bad"
                    onMouseDown={(e) => e.button === 1 && e.preventDefault()} // 휠클릭 자동스크롤 방지
                    onAuxClick={(e) => {
                      if (e.button === 1 && g && hist.onInfo) {
                        e.preventDefault();
                        onInfo({ kind: "generation", gen: g, x: e.clientX, y: e.clientY });
                      }
                    }}
                  >
                    <span className="scene-genfail-label">
                      {generationStatusLabelFor(st, g?.error, g?.execution_phase)}
                    </span>
                  </div>
                );
              })()
            ) : !g && !genKnown && !card.pendingGenerationAttempts?.length ? (
              // 아직 답을 못 받은 카드 — 완료된 것일 수 있다. '생성 중'이라고 말하지 않고 빈 바탕으로 둔다(제출 중인 카드는 아래 로고)
              <div className="scene-card-genbody" />
            ) : (
              // 생성중 — 로고와 서버 상태 엔진의 현재 단계를 함께 표시한다.
              <div
                className={"scene-card-genbody scene-genloading status-" + String(g?.status || card.status || "pending")}
                title={g ? generationStatusTitle(
                  g.status,
                  g.error,
                  g.execution_phase,
                  g.provider_status,
                  g.last_checked_at,
                  g.next_check_at,
                ) : undefined}
              >
                <span className="gen-generating">
                  <img src={higgsfieldLogo} alt="Higgsfield" className="scene-genloading-logo" draggable={false} />
                  <span className="gen-generating-label">
                    {generationStatusLabelFor(
                      String(g?.status || card.status || "pending"),
                      g?.error,
                      g?.execution_phase,
                    )}
                  </span>
                </span>
              </div>
            )
          ) : (
            // 아직 생성물이 없는 카드 — 'New' 글자 대신 흐린 회색 로고(Jay 2026-10-30, 생성 중의 밝은 맥동 로고와 구분)
            <div className="scene-card-genbody scene-genempty">
              <img src={higgsfieldLogo} alt="" className="scene-genempty-logo" draggable={false} />
            </div>
          )}
        </div>
      )}
      {/* 마지막으로 크게 열어본 카드 하나. 도구 오버레이(.thumb-overlay)는 평소 숨어 있어
          거기 넣으면 안 된다 — 이건 반대로 평소 보이고 호버 때 비켜준다. */}
      {lastViewed && <LastViewedBadge />}
      {/* 다중 결과 배지 — 이 카드에서 만든 결과가 2개 이상이면. 클릭=팝업으로 모아보기 */}
      {/* 겹친 장 + 숫자(라임 테두리 알약, Jay 12-01 — 펴지지 않음, 누르면 결과 창) */}
      {variantCount > 0 && !edit && <span className="scene-multi-badge" aria-label={`결과 ${variantCount}개`}><ResultStackIcon />{variantBadgeText(variantCount)}</span>}
      {variantCount > 0 && edit && (
        <button
          className="scene-multi-badge"
          title={`결과 ${variantCount}개 모두 보기`}
          aria-label={`결과 ${variantCount}개 모두 보기`}
          onMouseDown={(e) => e.stopPropagation()}
          onClick={(e) => {
            e.stopPropagation();
            edit.actions.setCardMenu(card.id);
          }}
        >
          <ResultStackIcon />{variantBadgeText(variantCount)}
        </button>
      )}
      {edit && <GenerationCardEditParts card={card} sel={sel} g={g} edit={edit} />}
    </>
  );
}

// 편집 형태에만 있는 조각 — 입력 단자·출력 포트·크기 손잡이·Generate 막대·태그 편집
function GenerationCardEditParts({ card, sel, g, edit }: { card: SceneCard; sel: boolean; g: Generation | null; edit: GenerationCardEditProps }) {
  const { laneDelta, selectedOnly, refOver, actions, tagEdit } = edit;
  return (
    <>
      {/* 4 입력 단자 — 위=모델(주황)·중간=레퍼런스(파랑)·아래=텍스트(보라)·맨아래=세트(금색, Set 노드만).
          연결 역할은 소스 노드 종류로 자동 판정되어 해당 레인으로 라우팅된다. */}
      {(
        [
          ["model", "model", "모델 입력"],
          ["ref", "ref", "레퍼런스 입력"],
          ["text", "text", "텍스트 입력"],
          ["set", "set", "세트 입력(폴더·태그) — Set 노드만"],
        ] as [SceneEdgeRole, ScenePortLane, string][]
      ).map(([role, lane, tip]) => (
        <span
          key={role}
          className={"scene-port in lane-" + role}
          data-role={role}
          style={{ top: `calc(50% + ${laneDelta(lane, card)}px)` }}
          title={tip}
        />
      ))}
      <span
        className="scene-port out"
        onMouseDown={(e) => actions.onOutPortDown(e, card.id)}
        title={"생성 출력\n드래그 = 다른 생성 카드에 연결"}
      />
      <span
        className="scene-resize"
        onMouseDown={(e) => actions.onResizeDown(e, card.id)}
        title="드래그 = 크기 조절"
      />
      {/* 이 카드만 선택했을 때 카드 아래 Generate 툴바 — 연결된 모델·레퍼런스·텍스트로 바로 생성(하단 프롬프트 재사용). */}
      {selectedOnly && sel && actions.showGenerateBar && (
        <div className="scene-cardgen-bar" onMouseDown={(e) => e.stopPropagation()}>
          <button
            className="scene-cardgen-step"
            title="배치 줄이기"
            onClick={(e) => {
              e.stopPropagation();
              actions.setCardBatch(card.id, cardBatch(card) - 1);
            }}
          >
            <StepIcon />
          </button>
          <span className="scene-cardgen-n" title="한 번에 생성할 장수(배치)">
            {cardBatch(card)}
          </span>
          <button
            className="scene-cardgen-step"
            title="배치 늘리기"
            onClick={(e) => {
              e.stopPropagation();
              actions.setCardBatch(card.id, cardBatch(card) + 1);
            }}
          >
            <StepIcon plus />
          </button>
          <button
            className="scene-cardgen-go"
            title={"Generate\n연결된 Comfy 는 이미 나온 결과를 쓰고(없으면 먼저 실행), 모델·레퍼런스·텍스트로 생성"}
            onClick={(e) => {
              e.stopPropagation();
              void actions.orchestrateGenerate(card.id);
            }}
          >
            Generate ✨
          </button>
          {actions.onRecover && (
            // 글씨 대신 세로점 3개 — 창 안에서 '되찾기'와 '담기'가 갈려 한 낱말로 못 적는다(Jay).
            // 글자 ⋮ 는 기준선 때문에 가운데가 틀어지므로 SVG 24격자 + grid center 로 그린다.
            <button
              className="scene-cardgen-recover"
              aria-label="이 카드에 생성물 붙이기"
              title="이 카드에 생성물 붙이기 — 떨어진 내 생성물 되찾기"
              onClick={(e) => {
                e.stopPropagation();
                actions.onRecover?.(card.id);
              }}
            >
              <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                <circle cx="12" cy="5" r="1.9" />
                <circle cx="12" cy="12" r="1.9" />
                <circle cx="12" cy="19" r="1.9" />
              </svg>
            </button>
          )}
        </div>
      )}
      {selectedOnly && sel && actions.showGenerateBar && refOver && (
        <div className="scene-cardgen-over"><RefOverLine items={refOver} /></div>
      )}
      {g && tagEdit.active && (
        <ResultTagEditor g={g} tagEdit={tagEdit} />
      )}
    </>
  );
}

export function ResultTagEditor({ g, tagEdit }: { g: Generation; tagEdit: GenerationCardEditProps["tagEdit"] }) {
  return (
    <div className="scene-tagpop" onMouseDown={(e) => e.stopPropagation()}>
      <TagEditor
        tags={g.tags}
        onChange={(next) => tagEdit.applyCardTags(g, next)}
        onWorkspaceCommand={
          tagEdit.applyCardWorkspace
            ? (operation, workspace) => tagEdit.applyCardWorkspace!(g, operation, workspace)
            : undefined
        }
        currentWorkspaceId={g.workspace_id}
        currentWorkspaceName={g.workspace_name}
        global={
          tagEdit.hasAutoTags
            ? {
                all: tagEdit.autoTagOptions,
                assigned: g.auto_tags ?? [],
                onChange: (next) => tagEdit.applyCardAutoTags(g, next),
              }
            : null
        }
        onClose={tagEdit.close}
      />
    </div>
  );
}
