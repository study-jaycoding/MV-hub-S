import { memo, useLayoutEffect, useMemo, useRef } from "react";
import type { Scene } from "../../../lib/scenes";
import { buildSceneKeepPreview } from "../../../lib/sceneKeep";
import { useT } from "../../../lib/i18n";
import type { SceneObjectToolbarProps } from "../SceneObjectToolbar";
import { CanvasToolIcon } from "../../common/ViewIcons";

export const PageCard = memo(function PageCard({ page, count = 0 }: { page?: Scene; count?: number }) {
  const t = useT();
  const preview = useMemo(() => page ? buildSceneKeepPreview(page.cards) : [], [page]);
  return <div className={`scene-page-card${page ? "" : " scene-page-missing"}`}>
    {/* 막대의 '페이지 놓기' 아이콘과 같은 겹친 장(Jay 12-02 시안 A) */}
    <span className="scene-page-badge"><CanvasToolIcon kind="page" /> {t("Page")}</span>
    {!page ? <div className="scene-page-empty"><strong>{t("페이지를 찾을 수 없습니다")}</strong><span>{t("지워졌거나 아직 받지 못했어요")}</span><span>{t("이 카드는 지워도 됩니다")}</span></div>
      : !page.cards.length ? <div className="scene-page-empty"><strong>{page.name}</strong><span>{t("더블클릭해 들어가기")}</span></div>
        : <><div className="scene-page-preview" aria-hidden="true">{preview.map(([kind, x, y, w, h], i) =>
          <span key={i} className={`scene-minimap-card k-${kind}`} style={{ position: "absolute", left: `${x / 10}%`, top: `${y / 10}%`, width: `${w / 10}%`, height: `${h / 10}%` }} />)}</div>
          <footer><strong><CanvasToolIcon kind="page" /> {page.name}</strong><span>{t("카드 {n}").replace("{n}", String(page.cards.length))}{count ? ` · ${t("페이지 {n}").replace("{n}", String(count))}` : ""}</span></footer></>}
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
