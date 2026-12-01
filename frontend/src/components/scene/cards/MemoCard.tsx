import { memo, useLayoutEffect, useRef, type MouseEvent } from "react";
import type { SceneCard } from "../../../lib/scenes";
import { memoTextStyle, normalizeMemoCard } from "../../../lib/sceneMemo";
import { inkOn } from "../sceneColors";
import { LockIcon } from "../../common/ViewIcons";

export const MemoCard = memo(function MemoCard({ card, editing, setEditTextId, setNodeText, flushPending, onResizeDown, onHeight }: {
  card: SceneCard; editing: boolean; setEditTextId: (id: string | null) => void;
  setNodeText: (id: string, text: string) => void; flushPending: () => void;
  onResizeDown: (event: MouseEvent, id: string) => void; onHeight: (id: string, height: number) => void;
}) {
  const safe = normalizeMemoCard(card), style = { ...memoTextStyle(safe), color: safe.color || inkOn(safe.bg) };
  const bodyRef = useRef<HTMLDivElement>(null), measureRef = useRef(() => {});
  measureRef.current = () => { const height = bodyRef.current?.parentElement?.offsetHeight; if (height) onHeight(card.id, height); };
  useLayoutEffect(() => {
    const el = bodyRef.current?.parentElement;
    if (!el) return;
    const observer = new ResizeObserver(() => measureRef.current());
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  const sig = JSON.stringify([safe.text, safe.w, safe.h, safe.fontFamily, safe.fontSize, safe.align, safe.bold, safe.author, safe.hideAuthor, editing]);
  useLayoutEffect(() => { measureRef.current(); }, [sig]);
  return <div ref={bodyRef} className="scene-memonode" style={{ background: safe.bg, ...style }} onDoubleClick={event => { event.stopPropagation(); if (!safe.locked) setEditTextId(card.id); }}>
    <div className="scene-memonode-body">
      {/* 같은 글 층이 높이를 정하므로 읽기와 textarea 전환 때 종이 크기가 튀지 않는다. */}
      <div className="scene-memonode-text" style={editing && !safe.locked ? { visibility: "hidden" } : undefined}>{safe.text + "\u200b"}</div>
      {editing && !safe.locked && <textarea autoFocus className="scene-memonode-edit" aria-label="메모 내용" placeholder="아무거나 쓰세요"
        value={safe.text} style={style} onMouseDown={event => event.stopPropagation()} onChange={event => setNodeText(card.id, event.target.value)}
        onBlur={() => { setEditTextId(null); flushPending(); }} onKeyDown={event => { event.stopPropagation(); if (event.key === "Escape") event.currentTarget.blur(); }} />}
    </div>
    {!safe.hideAuthor && <span className="scene-memonode-author" title={safe.author || "사용자"}>{safe.author || "사용자"}</span>}
    {safe.locked ? <span className="scene-memonode-lock" aria-label="잠긴 메모"><LockIcon locked /></span>
      : <div className="scene-resize scene-memonode-resize" onMouseDown={event => onResizeDown(event, card.id)} />}
  </div>;
});
