import type { ReactNode } from "react";

/** 편집 카드와 GPU 측정이 같은 글 층으로 줄바꿈·높이를 정한다. */
export function MemoContent({ text, author, hideAuthor, editing, children }: {
  text: string; author?: string; hideAuthor?: boolean; editing?: boolean; children?: ReactNode;
}) {
  return <>
    <div className="scene-memonode-body">
      <div className="scene-memonode-text" style={editing ? { visibility: "hidden" } : undefined}>{text + "\u200b"}</div>
      {children}
    </div>
    {!hideAuthor && <span className="scene-memonode-author" title={author || "사용자"}>{author || "사용자"}</span>}
  </>;
}
