// Head(제목) 카드 본문 — SceneBoard 렌더 분할(R2). 셸은 부모 소유, Fragment 만 반환(규칙은 OutputCard 참고).
import { memo } from "react";
import type { SceneCard } from "../../../lib/scenes";
import { headTextStyle } from "../../../lib/sceneHead";

type HeadCardEditProps = {
  mode?: "edit";
  card: SceneCard;
  editing: boolean;
  setEditTextId: (id: string | null) => void;
  setNodeText: (cardId: string, text: string) => void;
  flushPending: () => void;
};

// memo — 받은 값이 그대로면 다시 그리지 않는다(보드는 카드를 끄는 걸음마다 통째로 다시 그려진다 — ReferenceCard 의 주석 참고).
//  읽기 형태(mode "read") — GPU 보기 모드의 덧판·숨은 측정 칸. 변경 콜백 없이 글씨만(편집·색·크기 조절 없음).
export const HeadCard = memo(function HeadCard(props: HeadCardEditProps | { mode: "read"; card: SceneCard }) {
  const { card } = props;
  // Head(제목) — 포트 없는 주석 글씨. 박스는 글씨에 맞춰 자동 크기. 색·글씨크기는 선택 시 컨트롤로.
  const style = headTextStyle(card);
  if (props.mode === "read")
    return (
      <div className="scene-headnode-text" style={style}>
        {card.text || "제목"}
      </div>
    );
  const { editing, setEditTextId, setNodeText, flushPending } = props;
  return (
    <>
      {editing && !card.locked ? (
        // 편집 textarea — 멀티라인(Shift+Enter=줄바꿈, Enter=완료). 박스는 글씨에 맞춰 자동
        //  크기(field-sizing:content). rows 는 미지원 브라우저 폴백용 초기 줄 수.
        <textarea
          className="scene-headnode-edit"
          value={card.text || ""}
          placeholder="제목"
          autoFocus
          rows={Math.max(1, (card.text || "제목").split("\n").length)}
          wrap="off"
          style={style}
          onMouseDown={(e) => e.stopPropagation()}
          onBlur={() => { setEditTextId(null); flushPending(); }} // 편집 끝나면 밀린 저장 확정
          onChange={(e) => setNodeText(card.id, e.target.value)}
          onKeyDown={(e) => {
            e.stopPropagation();
            // 끝내기는 초점을 내려놓는 것으로 한다(글 카드와 같다) — 위 onBlur 가 밀린 저장을 확정한다. 편집 상태만 끄면 입력칸이
            //  사라질 뿐 blur 가 오지 않아, 쓴 글이 400ms 뒤에야 저장됐다: 그 안의 Ctrl+Z 가 방금 쓴 글을 건너뛰어 그 앞의 편집을
            //  되돌렸다(조작 규칙 44).
            if (e.key === "Escape") {
              e.currentTarget.blur();
              return;
            }
            // Enter=편집 완료, Shift+Enter=줄바꿈(기본 동작 허용).
            if (e.key === "Enter" && !e.shiftKey) {
              e.preventDefault();
              e.currentTarget.blur();
            }
          }}
        />
      ) : (
        <div
          className="scene-headnode-text"
          style={style}
          onDoubleClick={(e) => {
            e.stopPropagation();
            if (!card.locked) setEditTextId(card.id);
          }}
        >
          {card.text || "제목"}
        </div>
      )}

    </>
  );
});
