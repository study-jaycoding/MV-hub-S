import { useEffect, useRef, useState, type DragEvent, type KeyboardEvent, type MouseEvent } from "react";
import { displayRefThumb, hideBrokenImg, showLoadedImg } from "../../lib/media";
import { refSrc } from "../../lib/promptParts";
import type { ChipRef } from "../../lib/promptEditor";
import type { PreviewTarget } from "../../types";
import {
  seedanceHasTokenRoles,
  seedanceTrayBadge,
  seedanceTrayBadgeTitle,
  seedanceTrayRole,
  seedanceTrayTypeIndex,
  usesFrameRoles,
  usesMediaRefTokens,
  type SeedanceTokenRoles,
} from "../../lib/seedancePrompt";
import { isSeedAudio, referenceOverLimit, seedAudioRefMax } from "../../lib/spotlightPromptConfig";
import { addWindowMouseDrag, dragLost, removeWindowMouseDrag } from "../../lib/windowDrag";
import { MediaThumbnail } from "../MediaThumbnail";
import { RefOverLine } from "../common/RefOverLine";
import { EraserIcon } from "../common/ViewIcons";

// from_card: 이 참조가 씬의 연결된 레퍼런스 카드/리스트에서 온 것인지(SceneRef 와 왕복 시 보존해야
//   disconnect 후에도 유령 참조로 남지 않는다). 일반 트레이 항목엔 없음.
export type SpotlightTrayRef = ChipRef & { uid: string; from_card?: boolean };

interface Props {
  trayRefs: SpotlightTrayRef[];
  model: string;
  voiceSelected?: boolean;
  /** 보이스 체인지·번역 — 영상 1개 입력칸 안내(비었을 때)·읽은 길이·읽기 실패. 그 밖의 모델은 null. */
  videoNote?: string | null;
  liveSeedanceRoles: SeedanceTokenRoles;
  onDragOver: (event: DragEvent<HTMLElement>) => void;
  onDrop: (event: DragEvent<HTMLElement>) => void;
  onKeyDown: (event: KeyboardEvent<HTMLElement>) => void;
  onReorder: (from: number, insertIndex: number) => void; // 마우스 드래그로 확정된 순서변경(from → insertIndex)
  onRemove: (index: number) => void;
  onClearAll: () => void;
  onPreview?: (target: PreviewTarget) => void; // 항목 더블클릭 → 원본 크게 보기
  onRoleContextMenu?: (event: MouseEvent, uid: string) => void;
}

export function SpotlightRefTray({
  trayRefs,
  model,
  voiceSelected = false,
  videoNote = null,
  liveSeedanceRoles,
  onDragOver,
  onDrop,
  onKeyDown,
  onReorder,
  onRemove,
  onClearAll,
  onPreview,
  onRoleContextMenu,
}: Props) {
  const containerRef = useRef<HTMLDivElement>(null);
  // 순서변경 드래그 — 삽입 위치 세로 흰 선(화면좌표·fixed) + 잡고 있는 항목(흐리게)
  const [line, setLine] = useState<{ x: number; y: number; h: number } | null>(null);
  // 잡은 항목은 번호가 아니라 uid 로 든다 — 끄는 사이 트레이가 갈리면(키로 다른 카드를 골라 묶임이 바뀜) 번호는 다른 레퍼런스다(조작 규칙 45)
  const [fromUid, setFromUid] = useState<string | null>(null);
  const refsRef = useRef(trayRefs);
  refsRef.current = trayRefs;
  const over = referenceOverLimit(model, trayRefs);
  const cleanupRef = useRef<(() => void) | null>(null);
  useEffect(() => () => cleanupRef.current?.(), []); // 드래그 중 언마운트 시 리스너 정리

  // 항목을 마우스로 잡아 순서 변경 — HTML5 네이티브 드래그 대신(빠르게 움직여도 안정적).
  // 4px 이상 움직여야 시작(단일/더블 클릭은 그대로 미리보기·선택). 삽입 위치를 흰 세로선으로 표시.
  const startReorder = (e: MouseEvent<HTMLDivElement>, uid: string) => {
    if (e.button !== 0) return;
    if ((e.target as HTMLElement).closest("button")) return; // × 등 버튼은 제외
    const container = containerRef.current;
    if (!container) return;
    const startX = e.clientX;
    const startY = e.clientY;
    let dragging = false;
    let insertIndex = -1;
    const GAP = 4;
    const recompute = (cx: number, cy: number) => {
      const items = Array.from(container.querySelectorAll<HTMLElement>("[data-tidx]"));
      if (!items.length) return;
      // 가로 배치 — 중심이 포인터에 가장 가까운 항목 기준, 포인터가 그 중심보다 오른쪽이면 뒤에 삽입.
      let best = 0, bestD = Infinity, after = false;
      for (let i = 0; i < items.length; i++) {
        const r = items[i].getBoundingClientRect();
        const c = { x: r.left + r.width / 2, y: r.top + r.height / 2 };
        const d = Math.hypot(cx - c.x, cy - c.y);
        if (d < bestD) { bestD = d; best = i; after = cx > c.x; }
      }
      const idx = after ? best + 1 : best;
      // 선은 컨테이너 기준 로컬 좌표(absolute) — 독에 backdrop-filter 가 있어 position:fixed 는
      // 화면이 아니라 독 기준으로 잡혀 엉뚱한 곳에 놓인다. 가로 스크롤도 반영(scrollLeft/Top).
      const cr = container.getBoundingClientRect();
      const lx = (vx: number) => vx - cr.left + container.scrollLeft;
      const ly = (vy: number) => vy - cr.top + container.scrollTop;
      if (idx < items.length) {
        const r = items[idx].getBoundingClientRect();
        setLine({ x: lx(r.left) - GAP, y: ly(r.top), h: r.height });
      } else {
        const r = items[items.length - 1].getBoundingClientRect();
        setLine({ x: lx(r.right) + GAP - 3, y: ly(r.top), h: r.height });
      }
      insertIndex = idx;
    };
    const onMove = (ev: globalThis.MouseEvent) => {
      if (!dragging) {
        if (Math.hypot(ev.clientX - startX, ev.clientY - startY) < 4) return;
        dragging = true;
        setFromUid(uid);
      }
      recompute(ev.clientX, ev.clientY);
    };
    const finish = () => {
      removeWindowMouseDrag(onMove, onUp);
      cleanupRef.current = null;
      setLine(null);
      setFromUid(null);
    };
    // mouseup 을 놓친 끌기(Alt-Tab 으로 창을 떠남·단추를 뗀 채 온 움직임 — lib/windowDrag)는 순서를 바꾸지 않고 정리만 한다.
    const onUp = (ev: Event) => {
      const wasDragging = dragging && !dragLost(ev);
      const ii = insertIndex;
      finish();
      const from = refsRef.current.findIndex((ref) => ref.uid === uid); // 끄는 사이 그 항목이 사라졌으면 -1 — 옮기지 않는다
      if (wasDragging && ii >= 0 && from >= 0) onReorder(from, ii);
    };
    cleanupRef.current = finish;
    addWindowMouseDrag(onMove, onUp);
  };

  return (
    <div
      className="sl-reftray"
      tabIndex={0}
      onDragOver={onDragOver}
      onDrop={onDrop}
      onKeyDown={onKeyDown}
      onMouseDown={(e: MouseEvent<HTMLDivElement>) => {
        if (e.button !== 0) { e.preventDefault(); return; }
        if (!(e.target as HTMLElement).closest("button")) e.currentTarget.focus();
      }}
    >
      {/* 썸네일만 가로로 넘쳐 스크롤된다 — 비우기 단추는 이 칸 밖(바깥 틀)에 있어 스크롤 중에도 썸네일 위를 덮지 않는다(Codex C3) */}
      <div ref={containerRef} className="sl-reftray-scroll">
      {trayRefs.length === 0 ? (
        <div className="sl-reftray-empty">
          {videoNote ? videoNote : isSeedAudio(model)
            ? `오디오 ${seedAudioRefMax(model, voiceSelected)}개까지${voiceSelected || model !== "seed_audio" ? "" : " 또는 이미지 1개"} · 에셋 창 또는 탐색기에서 드래그하세요`
            : "에셋 창 또는 탐색기에서 파일을 여기로 드래그하세요 - 번호 순서대로 레퍼런스가 됩니다"}
        </div>
      ) : (
        trayRefs.map((ref, index) => {
          // 타입 순번(@image1, @video1 …)은 레퍼런스 토큰 쓰는 모든 모델에서 보인다(이미지 모델 포함).
          const tokenVisible = usesMediaRefTokens(model) || seedanceHasTokenRoles(liveSeedanceRoles);
          const badgeRole = seedanceTrayRole(trayRefs, index, liveSeedanceRoles);
          const badgeTitle = seedanceTrayBadgeTitle(badgeRole);
          // 역할(시작/끝/옴니)은 seedance 전용 개념 → seedance 모델에서만 번호 알약에 역할 클래스를 붙이고,
          //  시작·끝만 번호 앞에 금색 S·E 칸을 그린다(옴니·영상·오디오는 번호 색이 곧 종류, Jay 2026-10-29).
          const showRole = usesFrameRoles(model);
          const startOrEnd = showRole && (badgeRole === "start" || badgeRole === "end");
          const kind = ref.type === "video" ? "video" : (ref.type as string) === "audio" ? "audio" : "image";
          // 보이는 번호 = 프롬프트에 쓰는 번호(@image2, @video1 …).
          const displayIndex = tokenVisible ? seedanceTrayTypeIndex(trayRefs, index) : index + 1;
          return (
            <div
              key={ref.uid}
              className={"sl-reftray-item" + (fromUid === ref.uid ? " reordering" : "")}
              data-tidx={index}
              onContextMenu={(e) => { if (ref.type === "image") onRoleContextMenu?.(e, ref.uid); }}
              onMouseDown={(e) => startReorder(e, ref.uid)}
              onDoubleClick={() =>
                onPreview?.({
                  url: refSrc(ref.file_path) || ref.thumb,
                  type: ref.type,
                  name: ref.name,
                })
              }
              title={`${displayIndex}. ${ref.name} · ${badgeTitle} · 드래그=순서변경 · 더블클릭=크게 보기`}
            >
              <span className={`sl-reftray-num ${kind}${showRole ? ` ${badgeRole}` : ""}${startOrEnd ? " se" : ""}`}>
                {startOrEnd && <span className="sl-reftray-num-role">{seedanceTrayBadge(badgeRole)}</span>}
                {displayIndex}
              </span>
              {ref.type === "video" ? (
                <MediaThumbnail
                  thumb={displayRefThumb(ref, 256)}
                  isVideo
                  src={refSrc(ref.file_path)}
                  fallback={<span className="sl-reftray-ph" />}
                />
              ) : (ref.type as string) === "audio" ? (
                <span className="sl-reftray-ph audio">🎵</span>
              ) : displayRefThumb(ref) ? (
                <img
                  src={displayRefThumb(ref)}
                  alt=""
                  draggable={false}
                  onError={hideBrokenImg}
                  onLoad={showLoadedImg}
                />
              ) : (
                <span className="sl-reftray-ph" />
              )}
              <span className="sl-reftray-name">{ref.name}</span>
              {/* 연결된(from_card) 레퍼런스는 여기서 못 뺀다 — 캔버스에서 엣지를 끊어야 함(연결=레퍼런스). */}
              {ref.from_card ? (
                <span className="sl-reftray-linked" title="캔버스에서 연결된 레퍼런스 — 빼려면 엣지를 끊으세요">
                  🔗
                </span>
              ) : (
                <button
                  className="sl-reftray-x"
                  title="제거"
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => onRemove(index)}
                >
                  ×
                </button>
              )}
            </div>
          );
        })
      )}
      {/* 순서변경 삽입 위치 — 화면좌표(fixed) 흰 세로선 */}
      {line && (
        <div className="sl-reftray-line" style={{ left: line.x, top: line.y, height: line.h }} />
      )}
      </div>
      {videoNote && trayRefs.length > 0 && <div className="sl-reftray-note" role="status">{videoNote}</div>}
      {/* 개수 넘침 — 넘칠 때만(Jay 11-27). 셈은 트레이 기준: 펼친 상태의 레퍼런스는 트레이에 있다. 제출 검사(spotlightSubmit)가 최종이다 */}
      {over && <div className="sl-reftray-note"><RefOverLine items={over} /></div>}
      {/* 레퍼런스 비우기 — 생성 후에도 트레이는 남으므로(연속 변형용) 한 번에 초기화. 칸 오른쪽 위, 프롬프트의 복사 단추와 같은 세로줄(Jay 2026-10-22) */}
      {trayRefs.length > 0 && (
        <button
          type="button"
          className="sl-reftray-clear"
          title="레퍼런스 비우기 (캔버스에 연결된 레퍼런스는 남김)"
          aria-label="레퍼런스 비우기"
          onMouseDown={(e) => e.preventDefault()}
          onClick={onClearAll}
        >
          <EraserIcon />
        </button>
      )}
    </div>
  );
}
