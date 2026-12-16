import { useRef, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { APP_EVENTS } from "../../lib/appEvents";
import { downloadGeneration, downloadName } from "../../lib/download";
import { flashMsg } from "../../lib/flash";
import { clampMenuPosition } from "../../lib/folderContextMenu";
import { useT } from "../../lib/i18n";
import { thumbOf } from "../../lib/media";
import { modelMediaType } from "../../lib/modelCatalog";
import { checkResolveSelection } from "../../lib/resolveTransfer";
import { useEscapeClose } from "../../lib/useEscapeClose";
import { useOutsideMouseDown } from "../../lib/useOutsideMouseDown";
import type { Generation, InfoTarget, PreviewTarget } from "../../types";

/** 더 들어갈 곳이 없는 카드의 우클릭 메뉴(Jay 12-14 시안 deepest_menu_v1) — 어셋 파일·생성 카드·캔버스 생성 노드가 같이 쓴다.
 *  모양은 어셋 그래프 카드 메뉴(agv-card-menu)와 같고, 다빈치 줄은 구분선 뒤 주황 ◆. */
export interface CardMenuRow {
  key: string;
  label: string;
  icon: ReactNode;
  kbd?: string;
  run: () => void;
  blocked?: string; // 지금 할 수 없는 이유 — 줄이 흐리고, 누르면 이유만 알린다
  resolve?: boolean; // 다빈치로 보내기 줄(구분선 뒤·주황)
}

const icon = (d: string) => <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d={d} /></svg>;
export const CARD_MENU_ICON = {
  open: icon("M15 3h6v6M9 21H3v-6M21 3l-7 7M3 21l7-7"),
  info: icon("M12 3a9 9 0 1 0 0 18a9 9 0 1 0 0-18zM12 11v6M12 7.5v.5"),
  copy: icon("M10 8h10v12H10zM16 8V4H4v12h4"),
  folder: icon("M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"),
  download: icon("M12 4v11M7 10l5 5 5-5M5 20h14"),
  // 정보 창 '이미지 수정·영상 수정' 단추(ImageEditIcon·VideoEditIcon)와 같은 모양
  editImage: icon("M11 20H7a3 3 0 0 1-3-3V7a3 3 0 0 1 3-3h10a3 3 0 0 1 3 3v4M15 8h.01M4 15l4-4c.93-.89 2.07-.89 3 0l3 3M18.42 15.61a2.1 2.1 0 0 1 2.97 2.97L18 22h-3v-3z"),
  editVideo: icon("M11 20H7a3 3 0 0 1-3-3V7a3 3 0 0 1 3-3h10a3 3 0 0 1 3 3v4M10 8.5v5l4-2.5zM18.42 15.61a2.1 2.1 0 0 1 2.97 2.97L18 22h-3v-3z"),
  resolve: <svg viewBox="0 0 24 24"><path d="M12 3l9 9-9 9-9-9z" fill="currentColor" /></svg>,
};

// 폭 고정(Jay 12-15 시안 cardmenu_v1) — 제목 줄 없이, 가장 긴 줄 '다빈치로 보내기 · 12장'이 들어가는 폭. CSS .card-menu-fixed 와 같은 값
const MENU_W = 200;
const ROW_H = 32;

export function CardMenu({ x, y, rows, onClose, onBlocked }: {
  x: number;
  y: number;
  rows: CardMenuRow[];
  onClose: () => void;
  onBlocked: (reason: string) => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useEscapeClose(onClose, true, true, true);
  useOutsideMouseDown(ref, onClose, true, undefined, true);
  const height = 14 + rows.length * ROW_H + (rows.some((row) => row.resolve) ? 9 : 0);
  return createPortal(
    <div ref={ref} className="preview-menu agv-card-menu card-menu card-menu-fixed" role="menu"
      style={clampMenuPosition(x, y, window.innerWidth, window.innerHeight, MENU_W, height)}
      // 포털이라도 React 이벤트는 연 쪽(격자·판)으로 올라간다 — 단추 누름이 격자 고르기·판 끌기로 새지 않게(그래프 메뉴와 같다)
      onPointerDown={(e) => e.stopPropagation()} onPointerUp={(e) => e.stopPropagation()} onMouseDown={(e) => e.stopPropagation()}
      onDoubleClick={(e) => e.stopPropagation()} onKeyDown={(e) => e.stopPropagation()}
      onContextMenu={(e) => { e.preventDefault(); e.stopPropagation(); }}>
      {rows.map((row, index) => (
        <button key={row.key} type="button" role="menuitem" autoFocus={index === 0} data-menu={row.key}
          className={"preview-menu-item" + (row.resolve ? " card-menu-resolve" : "")} aria-disabled={row.blocked ? true : undefined}
          title={row.blocked || undefined}
          onClick={() => { onClose(); if (row.blocked) onBlocked(row.blocked); else row.run(); }}>
          {row.icon}{row.label}{row.kbd ? <kbd>{row.kbd}</kbd> : null}
        </button>
      ))}
    </div>,
    document.body,
  );
}

export interface GenerationMenuState {
  sceneId?: string;
  cardId?: string;
  gen: Generation;
  group: Generation[]; // 다빈치로 보낼 묶음 — 고른 묶음에 든 카드면 그 묶음, 아니면 그 카드 하나
  x: number;
  y: number;
}

/** 생성 카드 메뉴 — 생성 탭(폴더 없는 카드·폴더 창 안)과 캔버스(이름표 없는 노드)가 같이 쓴다. App 이 한 곳에서 그린다. */
export function GenerationCardMenu({ menu, onClose, onPreview, onInfo, onResolve }: {
  menu: GenerationMenuState;
  onClose: () => void;
  onPreview: (target: PreviewTarget) => void;
  onInfo: (target: InfoTarget) => void;
  onResolve?: (gens: Generation[]) => void;
}) {
  const t = useT();
  const { gen, group, x, y, ...canvas } = menu;
  const asset = gen.assets?.[0];
  const noFile = asset ? undefined : t("원본 파일이 없습니다");
  // 수정 줄은 결과 종류에 맞는 것 하나(정보 창과 같은 규칙, Jay 12-15 시안 editmenu_v1) — 파일이 아직 없으면 모델 종류로 가린다
  const kind = asset?.type ?? modelMediaType(gen.model);
  const editMode = kind === "image" || kind === "video" ? kind : null;
  const node = canvas.sceneId && canvas.cardId && !canvas.sceneId.startsWith("@") ? { sceneId: canvas.sceneId, cardId: canvas.cardId } : {};
  const rows: CardMenuRow[] = [
    { key: "preview", label: t("크게 보기"), icon: CARD_MENU_ICON.open, blocked: noFile,
      run: () => asset && onPreview({ url: asset.file_path, type: asset.type, name: gen.prompt.slice(0, 50) || t("(제목 없음)"), genId: gen.id, thumb: thumbOf(gen, 512), ...canvas }) },
    ...(editMode ? [{
      key: "edit", label: t(editMode === "image" ? "이미지 수정" : "영상 수정"),
      icon: editMode === "image" ? CARD_MENU_ICON.editImage : CARD_MENU_ICON.editVideo,
      blocked: gen.status !== "done" ? t("생성이 끝난 뒤 수정할 수 있습니다") : noFile,
      run: () => window.dispatchEvent(new CustomEvent(APP_EVENTS.partialEdit, { detail: { genId: gen.id, mode: editMode, ...node } })),
    }] : []),
    { key: "info", label: t("정보"), icon: CARD_MENU_ICON.info, run: () => onInfo({ kind: "generation", gen, x, y, ...canvas }) },
    { key: "download", label: t("다운로드"), icon: CARD_MENU_ICON.download, blocked: noFile,
      run: () => { if (asset) void downloadGeneration(asset.file_path, gen.id, downloadName(gen, asset.type)); } },
  ];
  if (onResolve) {
    const check = checkResolveSelection(group);
    rows.push({ key: "resolve", resolve: true, icon: CARD_MENU_ICON.resolve,
      label: group.length > 1 ? t("다빈치로 보내기 · {n}장").replace("{n}", String(group.length)) : t("다빈치로 보내기"),
      blocked: check.ok ? undefined : t(check.message), run: () => onResolve(group) });
  }
  return <CardMenu x={x} y={y} rows={rows} onClose={onClose} onBlocked={flashMsg} />;
}
