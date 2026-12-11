import { memo, useRef, type MouseEvent } from "react";
import { useSceneCardMeasure } from "../../../lib/useSceneCardMeasure";
import type { SceneCard } from "../../../lib/scenes";
import { memoTextStyle, normalizeMemoCard } from "../../../lib/sceneMemo";
import { inkOn } from "../sceneColors";
import { LockIcon } from "../../common/ViewIcons";
import { MemoContent } from "../../../shared/ui/MemoContent";

export const MemoCard = memo(function MemoCard({ card, editing, setEditTextId, setNodeText, flushPending, onResizeDown, onHeight }: {
  card: SceneCard; editing: boolean; setEditTextId: (id: string | null) => void;
  setNodeText: (id: string, text: string) => void; flushPending: () => void;
  onResizeDown: (event: MouseEvent, id: string) => void; onHeight: (id: string, height: number) => void;
}) {
  const safe = normalizeMemoCard(card), style = { ...memoTextStyle(safe), color: safe.color || inkOn(safe.bg) };
  const bodyRef = useRef<HTMLDivElement>(null);
  const sig = JSON.stringify([safe.text, safe.w, safe.h, safe.fontFamily, safe.fontSize, safe.align, safe.bold, safe.author, safe.hideAuthor, editing]);
  useSceneCardMeasure(() => bodyRef.current?.parentElement ?? null, sig, () => {
    const height = bodyRef.current?.parentElement?.offsetHeight;
    if (height) onHeight(card.id, height);
  });
  return <div ref={bodyRef} className="scene-memonode" style={{ background: safe.bg, ...style }} onDoubleClick={event => { event.stopPropagation(); if (!safe.locked) setEditTextId(card.id); }}>
    <MemoContent text={safe.text!} author={safe.author} hideAuthor={safe.hideAuthor} editing={editing && !safe.locked}>
      {editing && !safe.locked && <textarea autoFocus className="scene-memonode-edit" aria-label="메모 내용" placeholder="아무거나 쓰세요"
        value={safe.text} style={style} onMouseDown={event => event.stopPropagation()} onChange={event => setNodeText(card.id, event.target.value)}
        onBlur={() => { setEditTextId(null); flushPending(); }} onKeyDown={event => { event.stopPropagation(); if (event.key === "Escape") event.currentTarget.blur(); }} />}
    </MemoContent>
    {safe.locked ? <span className="scene-memonode-lock" aria-label="잠긴 메모"><LockIcon locked /></span>
      : <div className="scene-resize scene-memonode-resize" onMouseDown={event => onResizeDown(event, card.id)} />}
  </div>;
});
