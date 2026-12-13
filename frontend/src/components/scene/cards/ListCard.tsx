import { generationForCard } from "../../../lib/sceneMedia";
// 리스트(동종 수집기) 카드 본문 — SceneBoard 렌더 분할(R2). 셸은 부모 소유, Fragment 만 반환(규칙은 OutputCard 참고).
//  순서변경(startReorder)이 쓰는 data-reorder / data-reid 속성은 반드시 보존한다.
import { ownEntry } from "../../../lib/ownEntry";
import type React from "react";
import type { CSSProperties } from "react";
import { Fragment, memo, useSyncExternalStore } from "react";
import { assetVersionsSnapshot, subscribeAssetVersions } from "../../../lib/assetVersions";
import type { SceneCard, SceneEdge } from "../../../lib/scenes";
import { shownVariantCount, variantIds } from "../../../lib/scenes";
import type { Generation, PreviewTarget } from "../../../types";
import { collectListInputs, collectRenderGenCardIds, effectiveTextOf, listGenItems, listResultIds } from "../../../lib/sceneEdges";
import { generationInputKind, inputCountParts, refMediaType, refThumbSrc, type InputCountKind } from "../../../lib/sceneMedia";
import { useExpandedFloat } from "./useExpandedFloat";
import { getRefServerStatusVersion, refServerStatus, subscribeRefServerStatus } from "../../../lib/sceneAssetRelink";
import { hideBrokenImg, showLoadedImg, thumbOf } from "../../../lib/media";
import { copyText } from "../../../lib/flash";
import { CloudOffIcon, LinkOffIcon } from "../../common/ViewIcons";
import { CARD_W } from "../sceneColors";
import { normalizeFolder, sceneSetListRows } from "../../../lib/sceneSet";
import { FolderIcon } from "../../FolderIcon";

// 격자 칸 번호 알약 색 = 종류(이미지 파랑·영상 라임·오디오 보라 — 레퍼런스 줄과 같은 규칙, Jay 2026-10-29)
const kindOf = (type?: string) => (type === "video" ? "video" : type === "audio" ? "audio" : "image");
// 오디오는 썸네일이 없다 — 에셋 창 오디오 카드와 같은 음표 타일
const audioTile = <div className="audio-tile"><span className="audio-glyph">🎵</span></div>;

// 입력 개수(List·Render·View 공용, Jay 2026-12-04 확정 4차) — 노드 오른쪽 위 바깥에 종류 색 숫자를 회색 / 로 나눠,
//  올림·고름 때만 보인다(scene.css .scene-input-count). 합 2 미만이면 그리지 않는다.
const INPUT_COUNT_WORD: Record<InputCountKind, string> = {
  image: "이미지", video: "영상", audio: "오디오", text: "텍스트", asset: "어셋 SET", library: "라이브러리 SET", tagset: "태그만 SET",
};
// SET 한 장의 종류 — sceneSetListRows 와 같은 판정(normalizeFolder): 어셋 폴더 · 라이브러리 폴더 · 폴더 없이 태그만
const setInputKind = (c?: SceneCard): InputCountKind | null => {
  if (c?.kind !== "set") return null;
  const folder = normalizeFolder(c.setCfg?.folder);
  return folder?.kind === "asset" ? "asset" : folder ? "library" : "tagset";
};
export function InputCount({ kinds = [], parts = inputCountParts(kinds) }: { kinds?: ReadonlyArray<InputCountKind | null | undefined>; parts?: ReadonlyArray<readonly [InputCountKind, number]> }) {
  if (!parts.length) return null;
  return (
    <span className="scene-input-count" role="img" aria-label={"입력 " + parts.map(([k, n]) => `${INPUT_COUNT_WORD[k]} ${n}`).join(", ")}>
      {parts.map(([k, n], i) => (
        <span key={k}>
          {i > 0 && <span className="sep">/</span>}
          <span className={`k-${k}`}>{n}</span>
        </span>
      ))}
    </span>
  );
}

// memo — 받은 값이 그대로면 판이 다시 그려져도(줌 확정·이동·선택) 다시 그리지 않는다. 다른 카드가 움직이면 cardsById 가 새 객체라
//  그대로 다시 그린다(모은 것의 순서를 자리로 정한다). 넘어오는 함수의 정체성을 안 바꾸는 것은 보드의 몫이다.
type ListCardView = {
  card: SceneCard;
  cardsById: Map<string, SceneCard>;
  resolvedEdges: SceneEdge[];
  genData: Record<string, Generation>;
  disabledIds: Set<string>;
  missingIds: Set<string>; // 서버가 '없음'으로 돌려준 결과(휴지통) — 줄의 결과 수에서 뺀다(scenes.shownVariantCount)
  cardWidth: number; // widthOf(card) — 부모 계산(head 폭 측정 ref 의존이라 값으로 받음)
  workspaceId: string; // 서버에 없는 레퍼런스 판정의 열쇠(캔버스 탭의 공간) — ReferenceCard 와 같은 값
  getNodePreview: (cardId: string) => (p: PreviewTarget) => void;
};
type ListCardEdit = {
  rowSel: { listId: string; cids: Set<string> };
  reorderFrom: string | null;
  toggleRowSel: (listId: string, cid: string, additive: boolean) => void;
  startReorder: (e: React.MouseEvent, listId: string, cid: string, axis: "v" | "h", resultsOf?: string) => void;
  setCardMenu: (cardId: string | null) => void;
  addListAsReference: (items: SceneCard[]) => void;
  toggleListSplit: (listId: string, cid: string) => void; // 줄 앞 ▶ 묶음 / ▼ 개별
  toggleListResult: (listId: string, generationId: string) => void; // ▼ 개별 결과 줄의 눈(끄면 다음 노드에 안 넘김)
  onOutPortDown: (e: React.MouseEvent, cardId: string) => void;
  onResizeDown: (e: React.MouseEvent, cardId: string) => void;
  // 순서 바꾸기는 두 번 눌러 펼쳤을 때만(Jay 2026-11-09). 펼치면 텍스트 노드의 큰 편집 창처럼 카드 안에서 노드 폭 1.6배로 떠
  //  가려진 항목까지 보인다(Jay 2026-11-11). 접힌 노드는 그립을 숨기고 썸네일을 눌러도 노드를 끈다.
  expanded?: boolean;
  onCollapse?: () => void; // 바깥 누름·Esc
};
// 읽기 형태 안에서만 쓰는 빈 값 — 줄 고르기·순서·결과 창·복사·포트를 그리지도 걸지도 않고 펼치지도 않는다(받는 속성에는 변경 콜백이 없다)
const LIST_READ_ONLY: ListCardEdit = {
  rowSel: { listId: "", cids: new Set() }, reorderFrom: null, toggleRowSel: () => {}, startReorder: () => {}, setCardMenu: () => {},
  addListAsReference: () => {}, toggleListSplit: () => {}, toggleListResult: () => {}, onOutPortDown: () => {}, onResizeDown: () => {}, expanded: false,
};
// 결과 줄의 눈 — 켜짐(다음 노드에 넘김) / 빗금(안 넘김)
const EyeIcon = ({ off }: { off: boolean }) => (
  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    {off ? (
      <>
        <path d="M10.7 5.1A10.4 10.4 0 0 1 12 5c6.4 0 10 7 10 7a17 17 0 0 1-2.2 3.1M6.6 6.6C3.8 8.4 2 12 2 12s3.6 7 10 7a9.7 9.7 0 0 0 5.4-1.6" />
        <path d="M9.9 9.9a3 3 0 0 0 4.2 4.2" />
        <path d="M3 3l18 18" />
      </>
    ) : (
      <>
        <path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12z" />
        <circle cx="12" cy="12" r="3" />
      </>
    )}
  </svg>
);
// 줄 앞 펼침 화살표 — ▶ 묶음(대표 하나) · ▼ 개별(결과마다)
const SplitArrow = ({ open }: { open: boolean }) => (
  <svg width="8" height="8" viewBox="0 0 8 8" aria-hidden="true"><path d={open ? "M0 1.5h8L4 7.5z" : "M1.5 0v8L7.5 4z"} fill="currentColor" /></svg>
);

//  읽기 형태(mode "read") — GPU 보기 모드의 덧판·숨은 측정 칸. 미리보기(줄의 크게 보기)·카드 안 스크롤만.
export const ListCard = memo(function ListCard(props: (ListCardView & ListCardEdit & { mode?: "edit" }) | (ListCardView & { mode: "read" })) {
  const read = props.mode === "read";
  const { card, cardsById, resolvedEdges, genData, disabledIds, missingIds, cardWidth, workspaceId, getNodePreview } = props;
  const { rowSel, reorderFrom, toggleRowSel, startReorder, setCardMenu, addListAsReference, toggleListSplit, toggleListResult, onOutPortDown, onResizeDown, expanded = false, onCollapse } = read ? LIST_READ_ONLY : props;
  const reorderable = expanded;
  const floatRef = useExpandedFloat(expanded, onCollapse); // 펼침 표식·바깥 누름·Esc 접기(Render 노드와 같은 규칙)
  // 그릴 때 읽는 두 저장소(서버 판정 = 빨간 빗금·마크, 어셋 버전 = 썸네일 주소) — memo 뒤로 보드가 대신 그려 주지 않으니 직접 듣는다
  useSyncExternalStore(subscribeRefServerStatus, getRefServerStatusVersion, getRefServerStatusVersion);
  useSyncExternalStore(subscribeAssetVersions, assetVersionsSnapshot, assetVersionsSnapshot);
  const moveTip = reorderable ? "\n드래그 = 순서 바꾸기" : "\n더블클릭 = 크게 보고 순서 바꾸기";
  // 동종 수집기 — 생성카드들(→View 재생) 또는 텍스트들(→합친 텍스트). input(무선)은 실제 소스로 해석.
  const li = collectListInputs(card.id, cardsById, resolvedEdges);
  const sets = li.kind === "set" ? sceneSetListRows(li.setCardIds.map((id) => cardsById.get(id)!).filter(Boolean)) : null;
  // 입력 개수 — 장수로(생성물 = 중첩 list·render 를 펼친 목록, 레퍼런스 카드 = 장마다, 텍스트 = 줄마다), SET = SET 종류별. 혼합·빈 리스트는 안 셈.
  const inputKinds: (InputCountKind | null)[] =
    li.kind === "set"
      ? li.setCardIds.map((id) => setInputKind(cardsById.get(id)))
      : li.kind === "generation"
      ? listGenItems(li, cardsById, genData).map((item) => generationInputKind(item, genData)) // ▼ 개별은 결과마다 센다
      : li.kind === "reference"
        ? li.referenceCardIds.flatMap((id) => {
            const rc = cardsById.get(id);
            return rc?.kind === "reference" ? (rc.refs || []).map(refMediaType) : [generationInputKind(rc, genData)];
          })
        : li.kind === "text"
          ? li.sourceIds.map(() => "text" as const)
          : [];
  const label =
    li.kind === "generation"
      ? `생성물 ${li.generationCardIds.length}개`
      : li.kind === "text"
        ? `텍스트 ${li.sourceIds.length}개`
        : li.kind === "reference"
          ? `레퍼런스 ${li.referenceCardIds.length}개`
          : li.kind === "mixed"
            ? "⚠ 혼합 입력(사용 불가)"
            : li.kind === "invalid"
              ? "⚠ 잘못된 입력"
              : (
                  <>
                    생성/텍스트/레퍼런스
                    <br />
                    노드 연결
                  </>
                ); // 두 줄 가운데(Jay 2026-10-30 — 전엔 한 줄이 아무 데서나 꺾였다)
  // 리스트 카드를 늘리면 레퍼런스 썸네일도 비례해 커진다 — 최소=기본(42px), 최대=레퍼런스
  //  카드 2/3 의 1.5배(≈152px = 레퍼런스 카드 크기). 카드가 클수록 번호·장수 배지 글씨도
  //  비례해 커져 잘 보이게 한다. 펼친 칸은 노드 폭의 1.6배라 썸네일도 그만큼(같은 상한).
  const listThumbPx = Math.max(
    42,
    Math.min(Math.round(((CARD_W * 2) / 3) * 1.5), Math.round(((expanded ? cardWidth * 1.6 : cardWidth) / CARD_W) * 42)),
  );
  const listThumbBadgeFs = Math.max(8, Math.min(30, Math.round((listThumbPx * 8) / 42)));
  const listThumbsStyle: CSSProperties = {
    gridTemplateColumns: `repeat(auto-fill, ${listThumbPx}px)`,
  };
  (listThumbsStyle as Record<string, string | number>)["--lt-badge-fs"] = `${listThumbBadgeFs}px`;
  // 속은 한 벌만 그린다 — 접힌 노드에서는 카드 칸에, 펼치면 떠 있는 칸에(같은 항목 칸이 두 곳에 있지 않게: 순서 끌기가 칸 자리를 잰다)
  const body = (
        <div className="scene-listnode-body">
          {sets ? (
            <div className="scene-listrows" data-reorder>
              {sets.rows.map((row, index) => (
                <div key={row.id} className="scene-listrow scene-setlist-row" data-reid={row.id}>
                  {reorderable && <span className="scene-listrow-grip" title="드래그 = 순서 바꾸기"
                    onMouseDown={(e) => startReorder(e, card.id, row.id, "v")}>⠿</span>}
                  <span>{index + 1}</span>
                  {row.asset ? <FolderIcon width={16} height={14} /> : <span>📁</span>}
                  <span className="scene-setlist-name">{row.name}<small>{row.parent}</small><small>{row.tags}</small></span>
                </div>
              ))}
              <div className="scene-setlist-summary">{sets.label}</div>
              {sets.error && <div role="alert" className="scene-setlist-error">{sets.error}</div>}
            </div>
          ) : li.kind === "generation" ? (
            // 생성물 — 텍스트처럼 한 행씩(그립+작은 썸네일+라벨), 왼쪽 그립(⠿)을 잡아 드래그로 순서 변경.
            <div className="scene-listrows" data-reorder>
              {li.sourceIds.map((cid) => {
                const gc = cardsById.get(cid);
                // 중첩 소스(list·render) — 묶음 행으로 표시(내부 생성물 개수). 소비 시에만 펼쳐진다.
                if (gc?.kind === "list" || gc?.kind === "render") {
                  const nestedCount =
                    gc.kind === "list"
                      ? (() => {
                          const nested = collectListInputs(gc.id, cardsById, resolvedEdges);
                          return nested.kind === "generation" ? nested.generationCardIds.length : 0;
                        })()
                      : collectRenderGenCardIds(gc.id, cardsById, resolvedEdges).length;
                  const brsel = rowSel.listId === card.id && rowSel.cids.has(cid);
                  return (
                    <div
                      key={cid}
                      className={"scene-listrow" + (brsel ? " selrow" : "") + (reorderFrom === cid ? " reordering" : "")}
                      data-reid={cid}
                      title="중첩 소스 — 내부 생성물을 펼쳐 사용"
                      onClick={read ? undefined : (e) => { e.stopPropagation(); toggleRowSel(card.id, cid, e.ctrlKey || e.metaKey); }}
                    >
                      {reorderable && (
                        <span
                          className="scene-listrow-grip"
                          title="드래그 = 순서 바꾸기"
                          onMouseDown={(e) => startReorder(e, card.id, cid, "v")}
                          onClick={(e) => e.stopPropagation()}
                        >
                          ⠿
                        </span>
                      )}
                      <span className="scene-listrow-count">
                        <span className="scene-listrow-badge">
                          {gc.kind === "render" ? "렌더" : "리스트"} {nestedCount}
                        </span>
                      </span>
                    </div>
                  );
                }
                const gid = gc?.genId || (gc ? variantIds(gc)[0] : undefined);
                const gen = generationForCard(gc, gid ? ownEntry(genData, gid) : undefined);
                const src = gen ? thumbOf(gen, 128) : null;
                const n = gc ? shownVariantCount(gc, genData, (id) => missingIds.has(id)) : 0; // 이 카드에 생성된 결과 수 — 휴지통 결과는 뺀다
                const off = !!gid && disabledIds.has(gid); // 비활성(회색) 결과
                const rsel = rowSel.listId === card.id && rowSel.cids.has(cid);
                // ▶ 묶음 / ▼ 개별 — 결과가 둘 이상인 생성 카드만 고른다(Comfy·결과 하나는 흐리게)
                const canSplit = gc?.kind === "generation" && n > 1;
                const split = canSplit && !!card.listSplit?.includes(cid);
                const subIds = split && gc ? listResultIds(card, gc).filter((id) => !ownEntry(genData, id)?.deleted && !missingIds.has(id)) : [];
                const hidden = new Set(card.listHidden || []);
                let shownNo = 0; // 번호 = 넘기는 차례(눈 끈 결과는 '–')
                return (
                  <Fragment key={cid}>
                  <div
                    className={"scene-listrow" + (off ? " off" : "") + (rsel ? " selrow" : "") + (reorderFrom === cid ? " reordering" : "")}
                    data-reid={cid}
                    onClick={read ? undefined : (e) => { e.stopPropagation(); toggleRowSel(card.id, cid, e.ctrlKey || e.metaKey); }}
                  >
                    {reorderable && (
                      <span
                        className="scene-listrow-grip"
                        title="드래그 = 순서 바꾸기"
                        onMouseDown={(e) => startReorder(e, card.id, cid, "v")}
                        onClick={(e) => e.stopPropagation()}
                      >
                        ⠿
                      </span>
                    )}
                    <span
                      className={"scene-listrow-split" + (canSplit ? "" : " scene-listrow-split-none")}
                      role={canSplit && !read ? "button" : undefined}
                      aria-label={split ? "개별" : "묶음"}
                      title={!canSplit ? "결과가 하나뿐" : split ? "개별 — 결과마다 따로 넘긴다\n클릭 = 묶음으로" : "묶음 — 대표 결과 하나만 넘긴다\n클릭 = 결과마다 따로 넘기기"}
                      onMouseDown={canSplit && !read ? (e) => e.stopPropagation() : undefined}
                      onClick={canSplit && !read ? (e) => { e.stopPropagation(); toggleListSplit(card.id, cid); } : undefined}
                    >
                      <SplitArrow open={split} />
                    </span>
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
                      title={n > 0 && !read ? "클릭 = 이 카드의 생성 결과 모두 보기" : undefined}
                      onMouseDown={read ? undefined : (e) => e.stopPropagation()}
                      onClick={read ? undefined : (e) => {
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
                  {subIds.length > 0 && (
                  // ▼ 개별 결과 줄 묶음 — 그 카드 결과끼리만 순서를 바꾼다(data-reorder-results·data-resid, 바깥 줄 끌기의 data-reid 와 섞이지 않게)
                  <div className="scene-listrow-subs" data-reorder-results>
                  {subIds.map((vid) => {
                    const vgen = generationForCard(gc, ownEntry(genData, vid));
                    const vsrc = vgen ? thumbOf(vgen, 128) : null;
                    const off = hidden.has(vid);
                    return (
                      <div key={vid} data-resid={vid}
                        className={"scene-listrow scene-listrow-sub" + (disabledIds.has(vid) ? " off" : "") + (off ? " scene-listrow-hidden" : "") + (reorderFrom === vid ? " reordering" : "")}>
                        {reorderable && (
                          <span
                            className="scene-listrow-grip"
                            title="드래그 = 이 카드 결과끼리 순서 바꾸기"
                            onMouseDown={(e) => startReorder(e, card.id, vid, "v", cid)}
                            onClick={(e) => e.stopPropagation()}
                          >
                            ⠿
                          </span>
                        )}
                        <span className="scene-listrow-subn">{off ? "–" : ++shownNo}</span>
                        <span
                          className="scene-listrow-view"
                          title={vgen?.assets?.[0] ? "클릭 = 크게 보기" : undefined}
                          onMouseDown={(e) => e.stopPropagation()}
                          onClick={(e) => {
                            const a = vgen?.assets?.[0];
                            if (!a) return;
                            e.stopPropagation();
                            getNodePreview(cid)({ url: a.file_path, type: a.type, name: vgen?.prompt?.slice(0, 50) || "결과", genId: vid });
                          }}
                        >
                          {vsrc ? (
                            <img className="scene-listrow-thumb" src={vsrc} alt="" draggable={false} onError={hideBrokenImg} onLoad={showLoadedImg} />
                          ) : (
                            <span className="scene-listrow-thumb scene-listthumb-ph" />
                          )}
                        </span>
                        <span
                          className="scene-listrow-eye"
                          role={read ? undefined : "button"}
                          aria-label={off ? "안 넘김" : "넘김"}
                          title={off ? "다음 노드에 안 넘김\n클릭 = 다시 넘기기" : "다음 노드에 넘김\n클릭 = 이 결과 빼기"}
                          onMouseDown={read ? undefined : (e) => e.stopPropagation()}
                          onClick={read ? undefined : (e) => { e.stopPropagation(); toggleListResult(card.id, vid); }}
                        >
                          <EyeIcon off={off} />
                        </span>
                      </div>
                    );
                  })}
                  </div>
                  )}
                  </Fragment>
                );
              })}
            </div>
          ) : li.kind === "text" ? (
            // 텍스트들 — 각 텍스트를 한 행(카드)으로, 왼쪽 그립(⠿)을 잡아 드래그로 순서 변경.
            <div className="scene-listrows" data-reorder>
              {li.sourceIds.map((cid) => {
                // comfy(프롬프트)·text 카드 모두 유효 텍스트를 effectiveTextOf 로 — comfy 는 출력없으면 입력 프롬프트.
                const txt = effectiveTextOf(cid, cardsById, resolvedEdges).trim();
                return (
                  <div
                    key={cid}
                    className={"scene-listrow" + (reorderFrom === cid ? " reordering" : "")}
                    data-reid={cid}
                  >
                    {reorderable && (
                      <span
                        className="scene-listrow-grip"
                        title="드래그 = 순서 바꾸기"
                        onMouseDown={(e) => startReorder(e, card.id, cid, "v")}
                        onClick={(e) => e.stopPropagation()}
                      >
                        ⠿
                      </span>
                    )}
                    <span className="scene-listrow-text">{txt || "(빈 텍스트)"}</span>
                  </div>
                );
              })}
            </div>
          ) : li.kind === "reference" ? (
            // 레퍼런스 카드들 — 카드마다 대표 썸네일(첫 장)+장수 배지, 드래그해 순서 변경.
            //  썸네일·배지 크기는 리스트 카드 크기에 비례(listThumbsStyle: 그리드 열폭 + 배지 글씨).
            <div className="scene-listthumbs" data-reorder style={listThumbsStyle}>
              {li.referenceCardIds.map((cid, i) => {
                const rc = cardsById.get(cid);
                if (rc && rc.kind !== "reference") {
                  // 레퍼런스 + 생성물로 섞인 리스트의 생성물 항목(2026-10-22) — 그 결과물 한 장(장수 배지·서버 판정 없음)
                  const gid = rc.genId || variantIds(rc)[0];
                  const gen = generationForCard(rc, gid ? ownEntry(genData, gid) : undefined);
                  const genSrc = gen ? thumbOf(gen, 128) : null;
                  const genKind = kindOf(gen?.assets?.[0]?.type);
                  return (
                    <div
                      key={cid}
                      className={"scene-listthumb" + (reorderFrom === cid ? " reordering" : "")}
                      data-reid={cid}
                      title={`${i + 1}번 · 생성물` + moveTip}
                      onMouseDown={reorderable ? (e) => startReorder(e, card.id, cid, "h") : undefined}
                    >
                      {genKind === "audio" ? (
                        audioTile
                      ) : genSrc ? (
                        <img src={genSrc} alt="" draggable={false} onError={hideBrokenImg} onLoad={showLoadedImg} />
                      ) : (
                        <span className="scene-listthumb-ph" />
                      )}
                      <span className={`scene-listthumb-n k-${genKind}`}>{i + 1}</span>
                    </div>
                  );
                }
                const refs = rc?.refs || [];
                const src = refs[0] ? refThumbSrc(refs[0]) : null;
                const refKind = kindOf(refs[0]?.type); // 대표(첫 장)의 종류
                // 서버에 없는 레퍼런스(Jay 2026-09-29) — 대표(첫 장)가 서버에 없으면 붉은 빗금 + 아이콘,
                //  그 밖에 서버에 없는 장이 있으면(이 PC 에만 등) 오른쪽 위 마크. 판정은 ReferenceCard 와 같은 가게.
                const first = refs[0] ? refServerStatus(workspaceId, refs[0]) : undefined;
                // 판정 못 끝냄(incomplete)은 표시하지 않는다 — 없는지 모른다
                const statuses = refs.map((r) => refServerStatus(workspaceId, r));
                const flagged = statuses.some((st) => st && st !== "incomplete");
                const anyHeld = statuses.includes("held");
                return (
                  <div
                    key={cid}
                    className={"scene-listthumb" + (reorderFrom === cid ? " reordering" : "")}
                    data-reid={cid}
                    title={
                      `${i + 1}번 · 레퍼런스 ${refs.length}장` +
                      (anyHeld ? "\n연결 안 된 레퍼런스 있음" : flagged ? "\n서버에 없는 레퍼런스 있음" : "") +
                      moveTip
                    }
                    data-tip-tone={anyHeld || flagged ? "bad" : undefined}
                    onMouseDown={reorderable ? (e) => startReorder(e, card.id, cid, "h") : undefined}
                  >
                    {first === "missing" || first === "held" ? (
                      <>
                        <span className="scene-listthumb-ph off-server" />
                        <span className="scene-ref-offmini">{first === "held" ? <LinkOffIcon /> : <CloudOffIcon />}</span>
                      </>
                    ) : refKind === "audio" ? (
                      audioTile
                    ) : src ? (
                      <img src={src} alt="" draggable={false} onError={hideBrokenImg} onLoad={showLoadedImg} />
                    ) : (
                      <span className="scene-listthumb-ph" />
                    )}
                    <span className={`scene-listthumb-n k-${refKind}`}>{i + 1}</span>
                    {refs.length > 1 && (
                      <span className="scene-listthumb-cnt">{refs.length}</span>
                    )}
                    {flagged && first !== "missing" && first !== "held" && (
                      <span
                        className="scene-ref-offmark"
                        role="img"
                        aria-label="서버에 없음"
                        title={
                          first === "local"
                            ? "이 PC 에만 있음\n서버에 없음 — 다른 사람에게는 안 보입니다"
                            : anyHeld
                              ? "이 카드의 레퍼런스\n연결 안 된 것이 있습니다"
                              : "이 카드의 레퍼런스\n서버에 없는 것이 있습니다"
                        }
                        data-tip-tone={first === "local" ? "warn" : "bad"}
                      >
                        {anyHeld && first !== "local" ? <LinkOffIcon /> : <CloudOffIcon />}
                      </span>
                    )}
                  </div>
                );
              })}
            </div>
          ) : (
            label
          )}
        </div>
  );
  return (
    <>
      <div className="scene-card-hd list scene-card-hd-float">List</div>
      <div className="scene-card-inner scene-listnode">{!expanded && body}</div>
      {expanded && (
        // 텍스트 노드의 큰 편집 창과 같은 자리·폭(scene.css .scene-listfloat). 누름·두 번 누름이 카드 끌기·다시 펼치기로 번지지 않게.
        <div ref={floatRef} className="scene-listfloat" onMouseDown={(e) => e.stopPropagation()} onDoubleClick={(e) => e.stopPropagation()}>
          <div className="scene-card-inner scene-listnode">{body}</div>
        </div>
      )}
      {!read && li.kind === "text" && (
        <button
          className="scene-copy-btn"
          title="합친 텍스트 복사"
          onMouseDown={(e) => e.stopPropagation()}
          onClick={(e) => {
            e.stopPropagation();
            void copyText(li.text);
          }}
        >
          ⧉
        </button>
      )}
      {!read && li.kind === "generation" && li.generationCardIds.length > 0 && (
        <button
          className="scene-copy-btn"
          title="모든 생성물을 레퍼런스로 사용"
          onMouseDown={(e) => e.stopPropagation()}
          onClick={(e) => {
            e.stopPropagation();
            addListAsReference(listGenItems(li, cardsById, genData));
          }}
        >
          @
        </button>
      )}
      {!read && (
        <>
          <InputCount kinds={inputKinds} />
          <span className="scene-port in" title={"리스트 입력\n생성·텍스트·레퍼런스 카드를 이어 모은다"} />
          <span
            className={"scene-port out" + (li.kind === "set" ? " lane-set" : "")}
            onMouseDown={(e) => onOutPortDown(e, card.id)}
            title={"리스트 출력\n드래그 = View(재생)·생성 카드에 연결"}
          />
          <span
            className="scene-resize"
            onMouseDown={(e) => onResizeDown(e, card.id)}
            title="드래그 = 크기 조절"
          />
        </>
      )}
    </>
  );
});
