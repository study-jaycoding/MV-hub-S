import { memo, useLayoutEffect, useMemo, useRef, useState } from "react";
import { SceneNameInput } from "../SceneNameInput";
import type { Scene } from "../../../lib/scenes";
import { buildSceneKeepPreview } from "../../../lib/sceneKeep";
import { useT } from "../../../lib/i18n";
import type { SceneObjectToolbarProps } from "../SceneObjectToolbar";
import { CanvasToolIcon, GenCountIcon, NodeCountIcon } from "../../common/ViewIcons";

// 캔버스 안 페이지 카드 — 목록 카드와 같은 모양(Jay 12-03 시안 ⑤ A): 위 그림 칸 + 이름(앞 아이콘 없음) + 노드·생성(·하위 페이지) 아이콘 숫자
// 이름 줄에 마우스를 올리면 연필 → 그 자리 이름 칸(Jay 12-03). 카드 끌기·더블클릭(들어가기)으로 새지 않게 누름을 여기서 막는다
const keep = (event: React.SyntheticEvent) => event.stopPropagation();
export const PageCard = memo(function PageCard({ page, count = 0, onRename }: { page?: Scene; count?: number; onRename?: (id: string, name: string) => void }) {
  const t = useT();
  const [renaming, setRenaming] = useState(false);
  const nameRef = useRef<HTMLSpanElement>(null);
  // 넘치는 이름만 끝을 흐리게(글자 끝 '…' 금지) — 짧은 이름 끝 글자까지 흐려지지 않게 그릴 때마다 잰다
  useLayoutEffect(() => { const el = nameRef.current; if (el) el.dataset.overflow = String(el.scrollWidth > el.clientWidth); });
  const preview = useMemo(() => page ? buildSceneKeepPreview(page.cards) : [], [page]);
  const gens = page ? page.cards.filter(card => card.kind === "generation" || card.kind === "comfy").length : 0;
  return <div className={`scene-page-card${page ? "" : " scene-page-missing"}`}>
    {/* 막대의 '페이지 놓기' 아이콘과 같은 겹친 장(Jay 12-02 시안 A) */}
    <span className="scene-page-badge"><CanvasToolIcon kind="page" /> {t("Page")}</span>
    {!page ? <div className="scene-page-empty"><strong>{t("페이지를 찾을 수 없습니다")}</strong><span>{t("지워졌거나 아직 받지 못했어요")}</span><span>{t("이 카드는 지워도 됩니다")}</span></div>
      : <>
        <div className={`scene-page-preview${page.cards.length ? "" : " empty"}`} aria-hidden={page.cards.length ? true : undefined}>
          {page.cards.length ? preview.map(([kind, x, y, w, h], i) =>
            <span key={i} className={`scene-minimap-card k-${kind}`} style={{ position: "absolute", left: `${x / 10}%`, top: `${y / 10}%`, width: `${w / 10}%`, height: `${h / 10}%` }} />)
            : t("더블클릭해 들어가기")}</div>
        <footer>{renaming && onRename
          ? <span className="scene-page-card-rename" onMouseDown={keep} onDoubleClick={keep}>
            <SceneNameInput name={page.name} label="Page name" onRename={name => onRename(page.id, name)} onDone={() => setRenaming(false)} /></span>
          : <strong><span ref={nameRef}>{page.name}</span>{onRename && <button type="button" className="scene-page-rename" title="Rename" aria-label="Rename"
            onMouseDown={keep} onDoubleClick={keep} onClick={event => { keep(event); setRenaming(true); }}>
            <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3 13h3l7-7-3-3-7 7zM9 4l3 3" /></svg></button>}</strong>}
          <span className="scene-page-card-stats">
            <span title={t("노드")}><NodeCountIcon /><b>{page.cards.length}</b></span>
            <span title="Generations"><GenCountIcon /><b>{gens}</b></span>
            {count ? <span title="Pages"><CanvasToolIcon kind="page" /><b>{count}</b></span> : null}
          </span></footer></>}
  </div>;
});

export function PagePlacementPreview({ enabled, boardRef, cameraSource }: Pick<SceneObjectToolbarProps, "boardRef" | "cameraSource"> & { enabled: boolean }) {
  const ref = useRef<HTMLDivElement>(null), t = useT();
  useLayoutEffect(() => {
    const board = boardRef.current, preview = ref.current;
    if (!enabled || !board || !preview) return;
    let point: { x: number; y: number } | null = null;
    const place = () => {
      if (!point) { preview.hidden = true; return; }
      const box = board.getBoundingClientRect();
      preview.style.transform = `translate(${point.x - box.left}px, ${point.y - box.top}px) scale(${cameraSource.getSnapshot().z})`;
      preview.hidden = false;
    };
    const move = (event: MouseEvent) => {
      const target = event.target as HTMLElement;
      point = target === board || target.closest(".scene-canvas, .scene-grid") ? { x: event.clientX, y: event.clientY } : null;
      place();
    };
    const leave = () => { point = null; place(); };
    const off = cameraSource.subscribe(place);
    board.addEventListener("mousemove", move); board.addEventListener("mouseleave", leave);
    return () => { off(); board.removeEventListener("mousemove", move); board.removeEventListener("mouseleave", leave); preview.hidden = true; };
  }, [enabled, boardRef, cameraSource]);
  return <div className="scene-page-placement" ref={ref} hidden aria-hidden="true">{t("빈 페이지")}</div>;
}
