import { useEffect, useRef } from "react";
import { createPortal } from "react-dom";
import { backgroundKeysBlocked, isTypingTarget } from "../../lib/keyGate";
import { isKeyHandled, markKeyHandled } from "../../lib/keyHandled";
import type { AssetNode } from "../../types";
import { AssetFolderGrid } from "./AssetFolderGrid";

/** 어셋 우클릭 폴더 창(Jay 12-04 시안 ⑱ ④ — 메인 탭 카드 우클릭 '폴더 보기' 창과 같은 틀 folder-peek). 안 = 그 폴더 아래 파일 전부(지금
 *  필터·정렬 그대로, 추천 7). here 가 오면 그 파일에 '방금 누른 카드'를 달고 고른 채 보이게 한다(12-14 부터 파일 우클릭은 창 대신 메뉴라
 *  지금은 여는 곳이 없다). 창 안 카드 우클릭 = 메뉴(onFileMenu). 보기·크게 보기만이다 —
 *  도구 줄·색/태그 단축키는 없다. 뒤 화면은 연 쪽(AssetsView)이 inert 로 막는다. Esc·바깥 누름·✕ = 닫기.
 *  shortcut: 카드를 다 그린다(가상 목록 아님 — 먼 카드는 썸네일만 늦게 붙는다). 한 폴더 아래 파일이 수천 장이라 느려지면 그때 가상 목록으로. */
export function AssetFolderPeek({ project, path, files, here, scale, fit, lastViewedPath, onPreview, onFileMenu, onClose }: {
  project: string;
  path: string;
  files: AssetNode[];
  here: string | null;
  scale: number;
  fit: "cover" | "contain";
  lastViewedPath?: string;
  onPreview: (file: AssetNode) => void;
  onFileMenu?: (file: AssetNode, x: number, y: number) => void; // 창 안 카드 = 맨 안쪽 → 우클릭 메뉴(Jay 12-14)
  onClose: () => void;
}) {
  const winRef = useRef<HTMLElement>(null);
  const gridRef = useRef<HTMLDivElement>(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  useEffect(() => {
    winRef.current?.focus({ preventScroll: true }); // 키가 창으로 오게(메인 폴더 창과 같다)
    const card = [...(gridRef.current?.querySelectorAll<HTMLElement>("[data-file-path]") ?? [])]
      .find((el) => el.getAttribute("data-file-path") === here);
    card?.scrollIntoView?.({ block: "center" });
    // 창을 열 때 한 번 — 창은 열 때마다 새로 선다
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  // Esc — 초점이 창 밖(BODY — 크게 보기를 닫은 뒤)이어도 닫는다. 격자의 '고른 것 풀기'·위에 뜬 창이 이미 쓴 Esc 는 두고 간다.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented || isKeyHandled(e) || backgroundKeysBlocked() || isTypingTarget(e.target)) return;
      e.preventDefault();
      markKeyHandled(e);
      closeRef.current();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
  const noop = () => {};
  return createPortal(<>
    <div className="folder-peek-catcher" onMouseDown={onClose} />
    <section ref={winRef} className="folder-peek assets-folder-peek" role="dialog" aria-label="폴더 보기" tabIndex={-1}>
      <header className="folder-peek-hd">
        <span className="folder-peek-title" title={`${project} / ${path}`}>{path.split("/").pop() || project}</span>
        <span className="folder-peek-count">{files.length}</span>
        <button type="button" className="folder-peek-x" onClick={onClose} title="닫기 (Esc)">✕</button>
      </header>
      <AssetFolderGrid project={project} groups={[]} directFiles={files} scale={scale} fit={fit} layout="grid"
        lastViewedPath={lastViewedPath} initialSelected={here} herePath={here} scrollRef={gridRef} onScroll={noop}
        onEnter={noop} onOpenTab={noop} onPreview={onPreview} onFileMenu={onFileMenu} />
    </section>
  </>, document.body);
}
