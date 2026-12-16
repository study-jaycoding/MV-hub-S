import { generationForCard } from "../../../lib/sceneMedia";
// 렌더(배치 생성) 카드 본문 — SceneBoard 렌더 분할(R2). 셸은 부모 소유, Fragment 만 반환(규칙은 OutputCard 참고).
//  순서변경(startReorder)이 쓰는 data-reorder / data-reid 속성은 반드시 보존한다.
import { ownEntry } from "../../../lib/ownEntry";
import type React from "react";
import type { SceneCard, SceneEdge } from "../../../lib/scenes";
import { cardBatch, shownVariantCount, variantIds } from "../../../lib/scenes";
import type { Generation, PreviewTarget } from "../../../types";
import { collectRenderGenCardIds } from "../../../lib/sceneEdges";
import { hideBrokenImg, showLoadedImg, thumbOf } from "../../../lib/media";
import { StepIcon } from "../../common/ViewIcons";
import { useExpandedFloat } from "./useExpandedFloat";
import { InputCount } from "./ListCard";
import { generationInputKind } from "../../../lib/sceneMedia";

export function RenderCard({
  card,
  sel,
  cardsById,
  resolvedEdges,
  genData,
  disabledIds,
  missingIds,
  rowSel,
  reorderFrom,
  showRenderBar,
  toggleRowSel,
  toggleRenderCheck,
  startReorder,
  getNodePreview,
  setCardMenu,
  setCardBatch,
  orchestrateRender,
  onOutPortDown,
  onResizeDown,
  expanded = false,
  onCollapse,
}: {
  card: SceneCard;
  sel: boolean;
  cardsById: Map<string, SceneCard>;
  resolvedEdges: SceneEdge[];
  genData: Record<string, Generation>;
  disabledIds: Set<string>;
  missingIds: Set<string>; // 서버가 '없음'으로 돌려준 결과(휴지통) — 줄의 결과 수에서 뺀다(scenes.shownVariantCount)
  rowSel: { listId: string; cids: Set<string> };
  reorderFrom: string | null;
  showRenderBar: boolean; // sel && onRenderCards — 실행바 노출 조건(부모 prop 존재 여부 포함)
  toggleRowSel: (listId: string, cid: string, additive: boolean) => void;
  toggleRenderCheck: (renderId: string, cid: string) => void;
  startReorder: (e: React.MouseEvent, listId: string, cid: string, axis: "v" | "h") => void;
  getNodePreview: (cardId: string) => (p: PreviewTarget) => void;
  setCardMenu: (cardId: string | null) => void;
  setCardBatch: (cardId: string, n: number) => void;
  orchestrateRender: (renderId: string) => Promise<void>;
  onOutPortDown: (e: React.MouseEvent, cardId: string) => void;
  onResizeDown: (e: React.MouseEvent, cardId: string) => void;
  // 순서 바꾸기는 두 번 눌러 펼쳤을 때만 — List 노드와 같다(Jay 2026-12-03 시안 A). 접힌 노드는 그립을 숨긴다.
  expanded?: boolean;
  onCollapse?: () => void; // 바깥 누름·Esc
}) {
  const floatRef = useExpandedFloat(expanded, onCollapse);
  // 렌더(배치 생성) — 연결된 생성카드들을 모아 Render 버튼 한 번으로 각 카드를 연결 모델(없으면 하단 프롬프트 모델)·refs·텍스트로 생성.
  const gcids = collectRenderGenCardIds(card.id, cardsById, resolvedEdges);
  const unchecked = new Set(card.unchecked || []); // 체크 해제된(렌더 제외) 카드들
  const activeGcids = gcids.filter((cid) => !unchecked.has(cid)); // 실제 Render 대상(체크된 것만)
  // 렌더에 직접 연결된 comfy 중 '아직 생성물이 없는' 것 — 생성이 없어도 이들만으로 실행 가능.
  //  (이미 출력을 저장한 comfy 는 위 gcids 에 생성물로 잡히므로 중복 카운트 제외.)
  const renderComfyIds = resolvedEdges
    .filter((e) => e.to === card.id)
    .map((e) => cardsById.get(e.from))
    .filter((c): c is SceneCard => c?.kind === "comfy")
    .map((c) => c.id)
    .filter((id) => !gcids.includes(id));
  const renderCount = activeGcids.length + renderComfyIds.length;
  // 속은 한 벌만 그린다 — 접힌 노드에서는 카드 칸에, 펼치면 떠 있는 칸에(같은 줄이 두 곳에 있지 않게: 순서 끌기가 줄 자리를 잰다 — ListCard 와 같다)
  const body = (
        <div className="scene-listnode-body">
          {gcids.length ? (
            // 생성물 — 텍스트처럼 한 행씩(그립+작은 썸네일+개수). 두 번 눌러 펼치면 그립이 나와 끌어 순서 변경.
            <div className="scene-listrows" data-reorder>
              {gcids.map((cid) => {
                const gc = cardsById.get(cid);
                const gid = gc?.genId || (gc ? variantIds(gc)[0] : undefined);
                const gen = generationForCard(gc, gid ? ownEntry(genData, gid) : undefined);
                const src = gen ? thumbOf(gen, 128) : null;
                const n = gc ? shownVariantCount(gc, genData, (id) => missingIds.has(id)) : 0; // 휴지통 결과는 뺀다(ListCard 와 같은 수)
                const off = !!gid && disabledIds.has(gid); // 비활성(회색) 결과
                const rsel = rowSel.listId === card.id && rowSel.cids.has(cid);
                return (
                  <div
                    key={cid}
                    className={"scene-listrow" + (off ? " off" : "") + (rsel ? " selrow" : "") + (reorderFrom === cid ? " reordering" : "")}
                    data-reid={cid}
                    onClick={(e) => { e.stopPropagation(); toggleRowSel(card.id, cid, e.ctrlKey || e.metaKey); }}
                  >
                    {expanded && (
                      <span
                        className="scene-listrow-grip"
                        title="드래그 = 순서 바꾸기"
                        onMouseDown={(e) => startReorder(e, card.id, cid, "v")}
                        onClick={(e) => e.stopPropagation()}
                      >
                        ⠿
                      </span>
                    )}
                    <input
                      type="checkbox"
                      className="scene-listrow-check"
                      checked={!unchecked.has(cid)}
                      title={unchecked.has(cid) ? "렌더에서 빠짐\n클릭 = 렌더 대상으로" : "렌더 대상\n클릭 = 렌더에서 빼기"}
                      onMouseDown={(e) => e.stopPropagation()}
                      onClick={(e) => e.stopPropagation()}
                      onChange={() => toggleRenderCheck(card.id, cid)}
                    />
                    <span
                      className="scene-listrow-view"
                      title={gen?.assets?.[0] ? "클릭 = 크게 보기" : undefined}
                      onMouseDown={(e) => e.stopPropagation()}
                      onClick={(e) => {
                        const a = gen?.assets?.[0];
                        if (!a || !gid) return;
                        e.stopPropagation();
                        getNodePreview(cid)({ url: a.file_path, type: a.type, name: gen?.prompt?.slice(0, 50) || "결과", genId: gid });
                      }}
                    >
                      {src ? (
                        <img className="scene-listrow-thumb" src={src} alt="" draggable={false} onError={hideBrokenImg} onLoad={showLoadedImg} />
                      ) : (
                        <span className="scene-listrow-thumb scene-listthumb-ph" />
                      )}
                    </span>
                    <span
                      className="scene-listrow-count"
                      title={n > 0 ? "클릭 = 이 카드의 생성 결과 모두 보기" : undefined}
                      onMouseDown={(e) => e.stopPropagation()}
                      onClick={(e) => {
                        if (n <= 0) return;
                        e.stopPropagation();
                        setCardMenu(cid);
                      }}
                    >
                      {n > 0 ? (
                        <span className="scene-listrow-badge">▤ {n}</span>
                      ) : (
                        <span className="scene-listrow-empty">빈 카드</span>
                      )}
                    </span>
                  </div>
                );
              })}
            </div>
          ) : (
            "생성 노드 연결"
          )}
        </div>
  );
  const bar = sel && showRenderBar && <RenderBar card={card} renderCount={renderCount} setCardBatch={setCardBatch} orchestrateRender={orchestrateRender} />;
  return (
    <>
      <div className="scene-card-hd render scene-card-hd-float">Render</div>
      <div className="scene-card-inner scene-listnode scene-rendernode">{!expanded && body}</div>
      {expanded ? (
        // List 의 떠 있는 칸과 같은 자리·폭(scene.css .scene-listfloat). 막대도 칸 안에 — 칸 밑에 붙고, 눌러도 '바깥 누름'으로 접히지 않는다.
        <div ref={floatRef} className="scene-listfloat" onMouseDown={(e) => e.stopPropagation()} onDoubleClick={(e) => e.stopPropagation()}>
          <div className="scene-card-inner scene-listnode scene-rendernode">{body}</div>
          {bar}
        </div>
      ) : (
        bar
      )}
      {/* 입력 개수 — 이어진 생성물 전부(체크 해제 포함), 결과 없는 카드는 안 셈 */}
      <InputCount kinds={gcids.map((cid) => generationInputKind(cardsById.get(cid), genData))} />
      <span className="scene-port in" title={"렌더 입력\n생성 카드를 이어 모은다"} />
      <span
        className="scene-port out"
        onMouseDown={(e) => onOutPortDown(e, card.id)}
        title={"렌더 출력\n드래그 = 미리보기(View)에 연결 — 담긴 생성물을 차례로 재생"}
      />
      <span
        className="scene-resize"
        onMouseDown={(e) => onResizeDown(e, card.id)}
        title="드래그 = 크기 조절"
      />
    </>
  );
}

export function RenderBar({ card, renderCount, setCardBatch, orchestrateRender }: {
  card: SceneCard; renderCount: number; setCardBatch: (id: string, n: number) => void; orchestrateRender: (id: string) => Promise<void>;
}) {
  return (
    <div className="scene-cardgen-bar" onMouseDown={(e) => e.stopPropagation()}>
      <button
        className="scene-cardgen-step"
        title="배치 줄이기"
        onClick={(e) => {
          e.stopPropagation();
          setCardBatch(card.id, cardBatch(card) - 1);
        }}
      >
        <StepIcon />
      </button>
      <span className="scene-cardgen-n" title="각 카드에서 생성할 장수(배치)">
        {cardBatch(card)}
      </span>
      <button
        className="scene-cardgen-step"
        title="배치 늘리기"
        onClick={(e) => {
          e.stopPropagation();
          setCardBatch(card.id, cardBatch(card) + 1);
        }}
      >
        <StepIcon plus />
      </button>
      <button
        className="scene-cardgen-go"
        title={"렌더\n연결된 Comfy 를 먼저 실행하고, 체크된 생성 카드를 각자 생성\n모델 노드가 없으면 아래 프롬프트의 모델로"}
        disabled={!renderCount}
        onClick={(e) => {
          e.stopPropagation();
          if (renderCount) void orchestrateRender(card.id);
        }}
      >
        Render ▶ {renderCount}
      </button>
    </div>
  );
}
