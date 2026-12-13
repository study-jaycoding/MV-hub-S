import { generationForCard } from "../../../lib/sceneMedia";
// 텍스트 노드 카드 본문 — SceneBoard 렌더 분할(R2). 셸은 부모 소유, Fragment 만 반환(규칙은 OutputCard 참고).
//  ★포커스·캐럿 주의: 이 컴포넌트는 모듈 최상단 선언(타입 안정) — 편집 중 리렌더에도 편집칸이
//   리마운트되지 않아 포커스가 유지된다. 캐럿 위치는 부모 소유 caretPosRef(노드별, 글자 위치)로 복원.
import { ownEntry } from "../../../lib/ownEntry";
import type React from "react";
import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type MutableRefObject } from "react";
import { assetVersionsSnapshot, subscribeAssetVersions } from "../../../lib/assetVersions";
import type { SceneCard, SceneEdge } from "../../../lib/scenes";
import { variantIds } from "../../../lib/scenes";
import type { Generation } from "../../../types";
import { collectListInputs, effectiveTextOf, listGenItems } from "../../../lib/sceneEdges";
import { refThumbSrc } from "../../../lib/sceneMedia";
import { hideBrokenImg, showLoadedImg, thumbOf } from "../../../lib/media";
import { copyText } from "../../../lib/flash";
import {
  TEXT_TOKEN_SRC,
  buildTextTokenPill,
  caretMention,
  caretTextOffset,
  cutTextForView,
  editorText,
  placeCaretAtTextOffset,
  textTokenInfo,
  textViewBudget,
  wrapTextTokens,
} from "../../../lib/textNodeTokens";
import { breakTextTyping, recordTextEdit, redoTextEdit, startTextHistory, undoTextEdit, type TextEditHistory } from "../../../lib/textEditHistory";

// 앞뒤 입력과 묶지 않는 변경 — 되돌리면 이것만 돌아간다
const SEPARATE_INPUTS = new Set(["insertParagraph", "insertLineBreak", "insertFromPaste", "insertFromDrop", "deleteByCut"]);

// memo — 받은 값(카드·연결·생성 자료…)이 그대로면 판이 다시 그려져도(줌 확정·이동·선택) 다시 그리지 않는다. 다른 카드가 움직이면
//  cardsById 가 새 객체라 그대로 다시 그린다(연결된 것의 순서를 자리로 정한다). 넘어오는 함수의 정체성을 안 바꾸는 것은 보드의 몫이다.
type TextCardView = { card: SceneCard; cardsById: Map<string, SceneCard>; resolvedEdges: SceneEdge[]; genData: Record<string, Generation> };
type TextCardEdit = {
  editing: boolean;
  caretPosRef: MutableRefObject<Map<string, number>>;
  setEditTextId: (id: string | null) => void;
  setSelected: (ids: Set<string>) => void;
  setNodeText: (cardId: string, text: string) => void;
  flushPending: () => void;
  onOutPortDown: (e: React.MouseEvent, cardId: string) => void;
  onResizeDown: (e: React.MouseEvent, cardId: string) => void;
};
// 읽기 형태 안에서만 쓰는 빈 값 — 편집 칸·복사·포트를 그리지 않으므로 불릴 길이 없다(받는 속성에는 변경 콜백이 없다)
const READ_ONLY: TextCardEdit = {
  editing: false, caretPosRef: { current: new Map() }, setEditTextId: () => {}, setSelected: () => {}, setNodeText: () => {},
  flushPending: () => {}, onOutPortDown: () => {}, onResizeDown: () => {},
};

//  읽기 형태(mode "read") — GPU 보기 모드의 덧판·숨은 측정 칸. 글 보기·카드 안 스크롤만(더블클릭 편집·복사·포트·크기 손잡이 없음).
export const TextCard = memo(function TextCard(props: (TextCardView & TextCardEdit & { mode?: "edit" }) | (TextCardView & { mode: "read" })) {
  const read = props.mode === "read";
  const { card, cardsById, resolvedEdges, genData } = props;
  const { editing, caretPosRef, setEditTextId, setSelected, setNodeText, flushPending, onOutPortDown, onResizeDown } = read ? READ_ONLY : props;
  // 알약 썸네일 주소(refThumbSrc)는 어셋 버전을 읽는다 — memo 뒤로 보드가 대신 그려 주지 않으니 직접 듣는다
  useSyncExternalStore(subscribeAssetVersions, assetVersionsSnapshot, assetVersionsSnapshot);
  // 연결된 레퍼런스(레퍼런스 카드 refs + 생성물)를 순서대로 @image1/@video1... 에 매핑. input 은 실제 소스로 해석.
  const refSrcs = resolvedEdges
    .filter((e) => e.to === card.id)
    .map((e) => cardsById.get(e.from))
    .filter((c): c is SceneCard => !!c)
    .sort((a, b) => (a.y !== b.y ? a.y - b.y : a.x - b.x));
  const counters: Record<string, number> = {};
  const thumbByLabel = new Map<string, string | undefined>();
  // @ 고르기 목록의 항목(번호 = 알약과 같은 번호)
  const mentionRefs: { label: string; kind: "image" | "video" | "audio"; thumb?: string; name: string }[] = [];
  const addRef = (type: string | undefined, thumb?: string, name = "") => {
    const t = type === "video" ? "video" : type === "audio" ? "audio" : "image";
    counters[t] = (counters[t] || 0) + 1;
    const label = `@${t}${counters[t]}`;
    thumbByLabel.set(label, thumb);
    mentionRefs.push({ label, kind: t, thumb, name });
  };
  const addGenRef = (gc?: SceneCard) => {
    const gid = gc?.genId || (gc ? variantIds(gc)[0] : undefined);
    const gen = generationForCard(gc, gid ? ownEntry(genData, gid) : undefined);
    const type = gen?.assets?.[0]?.type;
    // 이름은 생성 카드 레퍼런스와 같은 규칙(features/canvas/references.ts)
    const name = gen?.source_name || (gid ? `${type === "video" ? "vid" : "img"}-${gid.slice(0, 8)}` : "");
    addRef(type, gen ? thumbOf(gen, 128) || undefined : undefined, name);
  };
  for (const s of refSrcs) {
    if (s.kind === "reference")
      (s.refs || []).forEach((r) => addRef(r.type, refThumbSrc(r), r.name || ""));
    else if (s.kind === "generation") addGenRef(s);
    else if (s.kind === "list") {
      // 리스트로 묶은 레퍼런스/생성물을 순서대로 펼쳐 @image1/@image2… 로 매핑.
      const li = collectListInputs(s.id, cardsById, resolvedEdges);
      if (li.kind === "reference")
        for (const cid of li.referenceCardIds) {
          const item = cardsById.get(cid);
          // 레퍼런스 + 생성물로 섞인 리스트(2026-10-22) — 생성물 항목은 그 결과물(그 카드의 refs 는 그 카드의 입력)
          if (item?.kind === "reference") (item.refs || []).forEach((r) => addRef(r.type, refThumbSrc(r), r.name || ""));
          else addGenRef(item);
        }
      else if (li.kind === "generation")
        for (const item of listGenItems(li, cardsById, genData)) addGenRef(item);
    }
  }
  // 텍스트를 토큰 기준으로 쪼개, 토큰은 인라인 알약(썸네일)으로, 나머지는 그대로(토큰 판정은 편집칸과 같은 lib/textNodeTokens).
  //  시작·끝 이미지(@simage2·@eimage2)는 이미지 2번의 썸네일로 — 역할 해석은 생성 때 seedanceTokenRoles 가 이 글 그대로 읽는다.
  const renderInline = (text: string) => {
    const re = new RegExp(TEXT_TOKEN_SRC, "gi");
    const out: React.ReactNode[] = [];
    let last = 0;
    let m: RegExpExecArray | null;
    let k = 0;
    while ((m = re.exec(text))) {
      if (m.index > last) out.push(text.slice(last, m.index));
      const { label, kind, key } = textTokenInfo(m);
      if (thumbByLabel.has(key)) {
        // 연결된 레퍼런스가 있는 토큰만 알약(썸네일). 없으면 그냥 텍스트로 둔다.
        const thumb = thumbByLabel.get(key);
        out.push(
          <span className={`scene-inlinetok k-${kind}`} key={`t${k++}`} title={label}>
            {kind === "audio" ? (
              <span className="scene-inlinetok-ph tok-audio">🎵</span>
            ) : thumb ? (
              <img src={thumb} alt="" draggable={false} onError={hideBrokenImg} onLoad={showLoadedImg} />
            ) : (
              <span className="scene-inlinetok-ph" />
            )}
            {label}
          </span>,
        );
      } else {
        out.push(label); // 연결 안 됨 → 그냥 @image1 텍스트
      }
      last = m.index + m[0].length;
    }
    if (last < text.length) out.push(text.slice(last));
    return out;
  };
  // 연결된 텍스트 소스(comfy 텍스트 출력·다른 텍스트 노드·텍스트 리스트)의 텍스트.
  const incomingText = refSrcs
    .map((s) => effectiveTextOf(s.id, cardsById, resolvedEdges))
    .filter((t) => t.trim())
    .join("\n");
  // 표시/사용 텍스트 = 내가 편집한 자기 텍스트 우선, 없으면 들어온 텍스트를 그대로(내가 적은 것처럼).
  const shownText = (card.text || "").trim() ? card.text || "" : incomingText;

  // 보기 칸에는 보이는 만큼만(lib/textNodeTokens cutTextForView) — 원문은 편집·마우스 올림·안쪽 스크롤·카드 안 포커스 때.
  //  선택은 원문 조건이 아니다(Ctrl+A 로 글 카드를 다 고르면 원문 수십만 자가 한꺼번에 다시 그려진다). 복사·편집칸·연결 입력은 늘 원문.
  const viewRef = useRef<HTMLDivElement>(null);
  const [hovered, setHovered] = useState(false);
  const [scrolled, setScrolled] = useState(false);
  const [focused, setFocused] = useState(false);
  const viewW = card.w ?? 400;
  const viewH = card.h ?? 300;
  // 늘린 배수 — 글·크기가 바뀌면 처음(1)부터 다시 잰다(값과 함께 기억해 렌더 중에 판정)
  const [growState, setGrowState] = useState({ text: shownText, w: viewW, h: viewH, grow: 1 });
  const growFits = growState.text === shownText && growState.w === viewW && growState.h === viewH;
  const grow = growFits ? growState.grow : 1;
  const fullView = editing || hovered || scrolled || focused;
  const viewLimit = textViewBudget(viewW, viewH) * grow;
  // 자르기는 글자 경계를 원문 처음부터 세므로(cutTextForView) 글·길이가 바뀔 때만 — 이 카드는 보드가 그릴 때마다 다시 그려진다
  const viewText = useMemo(() => (fullView ? shownText : cutTextForView(shownText, viewLimit)), [fullView, shownText, viewLimit]);
  const viewTrimmed = viewText.length < shownText.length;
  // 줄인 글이 보기 칸을 다 채우나 — 좁은 글자가 많으면 후보 길이로는 아래가 빌 수 있다. 내용·크기·줄이기가 바뀔 때만 잰다.
  useLayoutEffect(() => {
    const el = viewRef.current;
    if (!viewTrimmed || !el || el.clientHeight === 0) return; // 그려지지 않은 칸(숨김)은 재지 않는다
    if (el.scrollHeight <= el.clientHeight + 1) setGrowState({ text: shownText, w: viewW, h: viewH, grow: grow * 2 });
    // 후보 길이(viewLimit)도 본다 — 늘려도 같은 앞부분(예: 첫 글자 덩어리가 아주 길어 빈 글)이 나오면 다시 재지 않아 칸이 빈 채 멈췄다(독립 리뷰 P2)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [viewTrimmed, viewText, viewLimit, viewW, viewH]);
  useEffect(() => {
    const cardEl = viewRef.current?.closest(".scene-card");
    if (!cardEl) return;
    const onIn = () => setFocused(true);
    const onOut = (event: Event) => setFocused(cardEl.contains((event as FocusEvent).relatedTarget as Node | null));
    cardEl.addEventListener("focusin", onIn);
    cardEl.addEventListener("focusout", onOut);
    return () => {
      cardEl.removeEventListener("focusin", onIn);
      cardEl.removeEventListener("focusout", onOut);
    };
  }, []);

  // ── 편집칸(Jay 2026-10-29) — 쓰는 중에도 이어진 번호는 알약(lib/textNodeTokens: 원래 글자를 알약 안에 그대로 둬 저장 글은 친 그대로).
  //  치는 중인 토큰(캐럿이 걸친 것)은 글자로 두고 캐럿이 떠나면 알약 · 알약을 누르면 글자로 풀려 번호를 고친다.
  const editRef = useRef<HTMLDivElement>(null);
  const composingRef = useRef(false);
  const historyRef = useRef<TextEditHistory | null>(null); // 편집칸의 되돌리기 기록 — 열 때 새로 시작한다(lib/textEditHistory)
  const markEmpty = (el: HTMLElement) => el.toggleAttribute("data-empty", !editorText(el));
  // 밖에서 글이 바뀌면(처음 열 때·되돌리기·들어온 글 채택) 칸을 맞춘다 — 직접 친 글은 꺼낸 글과 같아 건드리지 않는다.
  useLayoutEffect(() => {
    const el = editRef.current;
    if (!el) return;
    const value = card.text || "";
    if (editorText(el) !== value) {
      el.textContent = value;
      wrapTextTokens(el, thumbByLabel, false);
      if (historyRef.current) historyRef.current = startTextHistory({ text: value, caret: value.length }); // 바뀐 글이 새 기준이다 — 지난 기록으로 덮지 않게
    }
    markEmpty(el);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editing, card.text]);
  // 편집 진입 — 초점과 캐럿(이전 편집 위치가 있으면 그곳, 없으면 맨 끝)
  useLayoutEffect(() => {
    const el = editRef.current;
    if (!editing || !el) return;
    el.focus();
    const len = editorText(el).length;
    const saved = caretPosRef.current.get(card.id);
    placeCaretAtTextOffset(el, saved != null ? Math.min(saved, len) : len);
    historyRef.current = startTextHistory({ text: editorText(el), caret: caretTextOffset(el) ?? len });
    return () => { historyRef.current = null; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editing]);

  // @ 고르기 — 편집 중 @ 를 치면 이 노드에 이어진 레퍼런스를 친 자리 바로 위에(위 자리가 모자라면 그 줄 아래).
  //  고르면 그 번호 알약 + 띄어쓰기를 그 자리에 넣는다. 시작·끝(@simage·@eimage)은 목록에 없다.
  const pickRef = useRef<HTMLDivElement>(null);
  const mentionNodeRef = useRef<Text | null>(null); // @ 가 든 글 조각(편집칸 DOM)
  const [mention, setMention] = useState<{ start: number; query: string } | null>(null);
  const [pickAt, setPickAt] = useState(0);
  const [pickPos, setPickPos] = useState<{ left: number; top: number; line: number; below: boolean } | null>(null);
  // Esc 로 닫은 @ — 그 @ 를 지우거나 캐럿이 그 앞으로 가기 전엔 다시 열지 않는다
  const dismissedRef = useRef<{ node: Text; start: number } | null>(null);
  // 글·캐럿이 바뀔 때마다 부른다. @ 자리·친 글자가 같으면 아무것도 바꾸지 않는다(↑↓ 로 고른 줄이 맨 위로 되돌아가지 않게).
  const detectMention = (el: HTMLElement) => {
    const found = caretMention(el);
    const d = dismissedRef.current;
    if (d && (!found || found.node !== d.node || d.node.data.charAt(d.start) !== "@" || found.start !== d.start)) dismissedRef.current = null;
    const next = found && !(dismissedRef.current && found.start === dismissedRef.current.start) ? found : null;
    const same = next && mention && next.node === mentionNodeRef.current && next.start === mention.start && next.query === mention.query;
    if (same || (!next && !mention)) return;
    mentionNodeRef.current = next?.node ?? null;
    setMention(next ? { start: next.start, query: next.query } : null);
    setPickAt(0);
  };
  const picks = mention
    ? mentionRefs.filter((r) => !mention.query || r.label.slice(1).includes(mention.query) || r.name.toLowerCase().includes(mention.query))
    : [];
  const showPick = editing && !!mention && (picks.length > 0 || mentionRefs.length === 0);
  const at = Math.min(pickAt, Math.max(0, picks.length - 1));
  const mentionStart = mention?.start ?? -1;
  // @ 글자의 자리 — 화면에 그려진 자리를 재서 카드 기준(레이아웃 px)으로. 캔버스 배율로 나눠 목록도 카드와 함께 커지고 작아진다.
  useLayoutEffect(() => {
    const el = editRef.current;
    const node = mentionNodeRef.current;
    const cardEl = el?.closest<HTMLElement>(".scene-card");
    if (!showPick || !el || !node || !cardEl || mentionStart < 0) { setPickPos(null); return; }
    const r = document.createRange();
    r.setStart(node, Math.min(mentionStart, node.length));
    r.setEnd(node, Math.min(mentionStart + 1, node.length));
    const rect = typeof r.getBoundingClientRect === "function" ? r.getBoundingClientRect() : null;
    const box = cardEl.getBoundingClientRect();
    const scale = cardEl.offsetWidth ? box.width / cardEl.offsetWidth : 1;
    if (!rect || !scale) { setPickPos({ left: 8, top: 8, line: 16, below: false }); return; }
    setPickPos({ left: (rect.left - box.left) / scale, top: (rect.top - box.top) / scale, line: rect.height / scale, below: false });
  }, [showPick, mentionStart, card.text]);
  // 위 자리가 모자라면(보드 위 끝을 넘으면) 그 줄 아래로 뒤집는다
  useLayoutEffect(() => {
    const el = pickRef.current;
    if (!el || !pickPos || pickPos.below) return;
    const limit = (el.closest(".scene-board") ?? document.documentElement).getBoundingClientRect().top;
    if (el.getBoundingClientRect().top < limit) setPickPos({ ...pickPos, below: true });
  }, [pickPos]);
  // 쓰는 동안(큰 편집 창·@ 목록이 카드 밖으로 뜬다) 카드를 다른 카드·연결 끝 점 층 위로(InputChannelPicker 와 같은 표시 — scene.css)
  //  + data-text-editing: 카드 자체 테두리·선택 빛을 숨겨 노드가 커진 것처럼(Jay 10-29 — 창 위로 튀어나와 두 겹처럼 보였다)
  useEffect(() => {
    const cardEl = editRef.current?.closest(".scene-card");
    if (!editing || !cardEl) return;
    cardEl.setAttribute("data-pop-open", "");
    cardEl.setAttribute("data-text-editing", "");
    return () => { cardEl.removeAttribute("data-pop-open"); cardEl.removeAttribute("data-text-editing"); };
  }, [editing]);

  // 칸이 바뀐 뒤 — 알약 감싸기(조합 중이 아니면, 치는 중인 토큰은 글자로) · 글 저장 · 캐럿 기억 · @ 감지 · 되돌리기 기록(조합이 끝난 뒤에 한 번)
  const syncEditor = (alone = false) => {
    const el = editRef.current;
    if (!el) return;
    if (!composingRef.current) wrapTextTokens(el, thumbByLabel, true);
    markEmpty(el);
    const value = editorText(el);
    if (value !== (card.text || "")) setNodeText(card.id, value);
    const off = caretTextOffset(el);
    if (off != null) caretPosRef.current.set(card.id, off);
    if (historyRef.current && !composingRef.current) recordTextEdit(historyRef.current, { text: value, caret: off ?? value.length }, performance.now(), alone);
    detectMention(el);
  };
  // 되돌리기·다시 실행 — 칸을 글자로 채우고 캐럿을 둔 뒤 평소 길(syncEditor)로 보낸다: 치는 중인 토큰 보호·저장·@ 판정이 입력 때와 같다
  const stepHistory = (move: typeof undoTextEdit) => {
    const el = editRef.current;
    const to = historyRef.current && move(historyRef.current);
    if (!el || !to) return;
    el.textContent = to.text;
    placeCaretAtTextOffset(el, to.caret);
    syncEditor();
  };
  const stepHistoryRef = useRef(stepHistory);
  stepHistoryRef.current = stepHistory;
  // 브라우저 기록이 칸을 건드리지 못하게 한다 — 우클릭 메뉴의 되돌리기·조합 중 Ctrl+Z 처럼 keydown 을 거치지 않고 오는 길. React 의 onBeforeInput 은 inputType 을 주지 않는다.
  useEffect(() => {
    const el = editRef.current;
    if (!editing || !el) return;
    const onBeforeInput = (event: InputEvent) => {
      if (event.inputType !== "historyUndo" && event.inputType !== "historyRedo") return;
      event.preventDefault();
      if (!composingRef.current) stepHistoryRef.current(event.inputType === "historyUndo" ? undoTextEdit : redoTextEdit);
    };
    el.addEventListener("beforeinput", onBeforeInput);
    return () => el.removeEventListener("beforeinput", onBeforeInput);
  }, [editing]);
  const choosePick = (label: string) => {
    const el = editRef.current;
    const node = mentionNodeRef.current;
    if (!el || !node || !mention || !el.contains(node)) return;
    const end = Math.min(node.length, mention.start + 1 + mention.query.length);
    const sel = window.getSelection();
    const r = document.createRange();
    r.setStart(node, mention.start);
    r.setEnd(node, end);
    sel?.removeAllRanges();
    sel?.addRange(r);
    mentionNodeRef.current = null;
    setMention(null);
    if (historyRef.current) breakTextTyping(historyRef.current); // 고르기는 치던 글과 따로 한 걸음이다
    // "@query" 를 고른 글자로 바꾼다 — 입력 이벤트로 저장되고 알약은 syncEditor 가 감싼다
    if (!document.execCommand?.("insertText", false, `${label} `)) {
      const tail = node.splitText(mention.start); // "@query…" 부터 떼어 낸다
      tail.deleteData(0, end - mention.start);
      const info = textTokenInfo(new RegExp(TEXT_TOKEN_SRC, "i").exec(label)!);
      const space = document.createTextNode(" ");
      node.after(buildTextTokenPill(info, thumbByLabel.get(info.key)), space);
      r.setStart(space, 1);
      r.collapse(true);
      sel?.removeAllRanges();
      sel?.addRange(r);
    }
    syncEditor(true);
    if (historyRef.current) breakTextTyping(historyRef.current); // 바로 이어 친 글이 고르기에 묶이지 않게 — 편집 명령의 입력 이벤트가 이미 위에서 기록했다
  };
  return (
    <>
      {/* 본문(보기=토큰 인라인 알약, 더블클릭 시 그 위에 큰 편집 창 — 쓰는 중에도 알약). 연결로 들어온 텍스트도 여기 그대로
          나타나며, 더블클릭하면 그 텍스트가 편집 본문으로 채택돼 바로 수정·사용된다. */}
      <div className="scene-card-hd text scene-card-hd-float">Text</div>
      <div className="scene-card-inner">
        <div
          ref={viewRef}
          className={"scene-textview-inline" + (editing ? " is-editing" : "")}
          onMouseEnter={() => setHovered(true)}
          onMouseLeave={() => setHovered(false)}
          onScroll={(e) => setScrolled(e.currentTarget.scrollTop > 0)}
          onDoubleClick={read ? undefined : (e) => {
            e.stopPropagation();
            setSelected(new Set([card.id]));
            // 자기 텍스트가 비어있고 들어온 텍스트가 있으면, 그걸 편집 본문으로 채택(한 번).
            if (!(card.text || "").trim() && incomingText.trim())
              setNodeText(card.id, incomingText);
            setEditTextId(card.id); // 더블클릭 = 편집 전환(단일 클릭/드래그는 카드 이동)
          }}
        >
          {shownText ? (
            renderInline(viewText)
          ) : (
            <span className="scene-textnode-ph2">텍스트 입력</span>
          )}
        </div>
      </div>
      {editing && (
        // 큰 편집 창(Jay 2026-10-29 시안 B) — 쓰는 동안 노드 위에 노드 폭의 1.6배로 떠서 쓴다(그 아래 노드는 숨겨 노드가 커진 것처럼). 노드 크기·연결선은 그대로.
        //  ★보기 칸과 다른 요소다 — 같은 div 를 다시 쓰면 편집칸에 손으로 넣은 글·알약(React 밖)이 남은 채 보기 내용이 덧붙어
        //   글이 두 번 보였다(Jay 2026-10-29 화면).
        <div className="scene-textfloat" onMouseDown={(e) => e.stopPropagation()}>
          <div
            ref={editRef}
            className="scene-textnode scene-textedit"
            contentEditable="plaintext-only" // 붙여넣기·줄바꿈을 브라우저에 맡겨 서식 없는 글로 받고 Ctrl+Z 기록을 지킨다
            suppressContentEditableWarning
            tabIndex={0}
            role="textbox"
            aria-multiline="true"
            aria-label="텍스트"
            data-placeholder="텍스트 입력"
            spellCheck={false}
            onMouseDown={(e) => e.stopPropagation()}
            onInput={(e) => syncEditor(SEPARATE_INPUTS.has((e.nativeEvent as InputEvent).inputType))}
            onKeyUp={(e) => { if (!(showPick && ["ArrowUp", "ArrowDown", "Enter", "Tab"].includes(e.key))) syncEditor(); }}
            onClick={(e) => {
              // 알약을 누르면 글자로 풀어 번호를 고친다(캐럿이 떠나면 다시 알약 — 생성창 프롬프트와 같다)
              const pill = (e.target as HTMLElement).closest?.("[data-tok]");
              if (pill && editRef.current?.contains(pill)) {
                const text = document.createTextNode(editorText(pill));
                pill.replaceWith(text);
                const r = document.createRange();
                r.setStart(text, text.length);
                r.collapse(true);
                const sel = window.getSelection();
                sel?.removeAllRanges();
                sel?.addRange(r);
              }
              syncEditor();
            }}
            onBlur={() => {
              const el = editRef.current;
              if (el) wrapTextTokens(el, thumbByLabel, false); // 치다 남긴 토큰도 칸을 떠나면 알약
              setMention(null);
              setEditTextId(null);
              flushPending(); // 편집 끝나면 밀린 저장 확정
            }}
            onCompositionStart={() => { composingRef.current = true; }}
            onCompositionEnd={() => { composingRef.current = false; syncEditor(); }}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing || e.keyCode === 229) return; // 한글 조합 중 Enter 는 글자 확정
              const letter = e.key.toLowerCase();
              if ((e.ctrlKey || e.metaKey) && !e.altKey && (letter === "z" || letter === "y")) {
                e.preventDefault();
                stepHistory(letter === "y" || e.shiftKey ? redoTextEdit : undoTextEdit);
                return;
              }
              if (showPick && picks.length) {
                if (e.key === "ArrowDown" || e.key === "ArrowUp") {
                  e.preventDefault();
                  e.stopPropagation();
                  setPickAt((at + (e.key === "ArrowDown" ? 1 : picks.length - 1)) % picks.length);
                  return;
                }
                if (e.key === "Enter" || e.key === "Tab") {
                  e.preventDefault();
                  e.stopPropagation();
                  choosePick(picks[at].label);
                  return;
                }
              }
              // Esc = 편집 끝(제목 카드와 같다 — 전엔 다른 곳을 눌러야만 끝났다). 같은 Esc 가 보드의 선택까지 풀지 않게 여기서 멈춘다.
              //  @ 목록이 떠 있으면 목록만 닫는다.
              if (e.key !== "Escape") return;
              e.stopPropagation();
              if (showPick) {
                const node = mentionNodeRef.current;
                dismissedRef.current = node && mention ? { node, start: mention.start } : null;
                setMention(null);
                return;
              }
              e.currentTarget.blur();
            }}
          />
        </div>
      )}
      {showPick && (
        // 생성창 @ 목록과 같은 모양(.sl-mention) — 누르는 동안 편집칸 초점을 지키고, 카드 끌기로 번지지 않게
        <div
          ref={pickRef}
          className="sl-mention scene-textmention"
          style={
            !pickPos
              ? { visibility: "hidden" }
              : pickPos.below
                ? { left: pickPos.left, top: pickPos.top + pickPos.line + 4 }
                : { left: pickPos.left, top: pickPos.top - 4, transform: "translateY(-100%)" }
          }
          onMouseDown={(e) => { e.preventDefault(); e.stopPropagation(); }}
        >
          <div className="sl-mention-head">
            레퍼런스 (@image1)
            <span className="sl-mention-hint">↑↓ · Enter · Esc</span>
          </div>
          <div className="sl-mention-list">
            {picks.length ? (
              picks.map((r, i) => (
                <button
                  key={r.label}
                  type="button"
                  className={"sl-mention-item" + (i === at ? " on" : "")}
                  onMouseEnter={() => setPickAt(i)}
                  onClick={() => choosePick(r.label)}
                >
                  {r.thumb ? (
                    <img src={r.thumb} alt="" draggable={false} onError={hideBrokenImg} onLoad={showLoadedImg} />
                  ) : (
                    <span className="sl-mention-ph">{r.kind === "audio" ? "🎵" : "🖼"}</span>
                  )}
                  <span className={"sl-mention-name sl-tok sl-mention-tok sl-tok-" + r.kind}>{r.label}</span>
                  <span className="sl-mention-tags">{r.name}</span>
                </button>
              ))
            ) : (
              <div className="sl-mention-empty">이 텍스트 노드에 이어진 레퍼런스가 없습니다</div>
            )}
          </div>
        </div>
      )}
      {!read && (
        <>
          <button
            className="scene-copy-btn"
            title={"텍스트 전체 복사\n연결 입력 + 편집 텍스트"}
            onMouseDown={(e) => e.stopPropagation()}
            onClick={(e) => {
              e.stopPropagation();
              void copyText(
                effectiveTextOf(card.id, cardsById, resolvedEdges),
              );
            }}
          >
            ⧉
          </button>
          <span
            className="scene-port in"
            title={"텍스트 입력\n레퍼런스(@토큰)·텍스트(Comfy 결과·텍스트 노드)를 잇는다"}
          />
          <span
            className="scene-port out"
            onMouseDown={(e) => onOutPortDown(e, card.id)}
            title={"텍스트 출력\n드래그 = 생성 카드 텍스트 입력에 연결"}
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
