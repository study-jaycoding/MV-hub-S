// 미디어 미리보기 — 이미지/동영상 클릭 시 떠오르는 플로팅 창(정보 팝업과 같은 구성).
// 새 브라우저 탭을 열지 않고 이 창에서 보여주고, 영상은 재생한다.
// 헤더를 잡고 드래그해 옮긴다. Esc/바깥 클릭으로 닫음.
import { isTopLayer, useModalFocus } from "../lib/keyGate";
import { useEscapeClose } from "../lib/useEscapeClose";
import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type ComponentProps, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { api } from "../api";
import { TEAM_SCOPE, recordGenerationView } from "../lib/generationViews";
import { APP_EVENTS } from "../lib/appEvents";
import { downloadGeneration, downloadOne, fetchBlob } from "../lib/download";
import { flashMsg } from "../lib/flash";
import { previewShowsTarget } from "../lib/commentTarget";
import { hubHasFeature } from "../lib/hubFeatures";
import { isKtResult, saveKtResult } from "../lib/ktResult";
import { copyPng, imagePng, saveBlobAs, videoFramePng } from "../lib/mediaCapture";
import { addWindowPointerDrag, keepHeadReachable, removeWindowPointerDrag } from "../lib/windowDrag";
import type { CommentDrawingView, Generation, PreviewItem, PreviewTarget } from "../types";
import { CommentDrawModal } from "./comment/CommentDrawModal";
import { CloseIcon, CopyIcon } from "./common/ViewIcons";
import { LoadRing } from "./common/LoadRing";
import { StrokesCanvas, UNSUPPORTED_DRAWING, secLabel, useCommentDrawing } from "./GenCommentPanel";
import { GenerationCard } from "./GenerationCard";
import type { CanvasGenerationTarget } from "../lib/canvasGenerationRecovery";

/** Ctrl 카드 단추(생성물) — 격자 카드(GenerationCard)에 주는 것과 같은 앱 동작. App 이 AppOverlays 로 넘긴다. */
export type PreviewCardActions = Pick<ComponentProps<typeof GenerationCard>,
  "canFinalize" | "onReview" | "onPublish" | "onUnpublish" | "onFinalize" | "onUnfinalize" | "onSetTags" | "onSetAutoTags"
  | "autoTagOptions" | "onRegenerate" | "onImport" | "onInfo" | "onOpenFolder" | "onOpenComments" | "myCreatorUid"> & {
    onSceneRegenerate?: (g: Generation, target: CanvasGenerationTarget) => void;
  };

// Ctrl 카드 단추(어셋) — 어셋 화면이 그 칸(AssetCell)을 그려 주는 함수를 등록한다(칸의 동작이 그 화면 상태에 있다).
//  tagging·onTagging = 이 창 칸의 태그 입력 — 격자 칸의 입력과 따로 둔다(같은 상태면 두 칸에 입력이 같이 열려 서로 초점을 뺏고 둘 다 닫혔다, 11-09 Jay: T 무반응)
type AssetCardRender = (item: PreviewItem, box: { width: number; height: number }, tagging: boolean, onTagging: (on: boolean) => void) => ReactNode;
// 어셋 c 키 = Ctrl 카드 C 와 같은 작은 코멘트 창 열기(설계 어셋코멘트그림 §4) — 그 칸을 그린 화면이 연다. 열었으면 참
type AssetCommentOpen = (item: PreviewItem) => boolean;
let assetCardRender: AssetCardRender | null = null;
let assetCommentOpen: AssetCommentOpen | null = null;
const assetCardListeners = new Set<() => void>();
export function registerAssetPreviewCard(render: AssetCardRender, openComment?: AssetCommentOpen): () => void {
  assetCardRender = render;
  assetCommentOpen = openComment ?? null;
  assetCardListeners.forEach((listener) => listener());
  return () => {
    if (assetCardRender !== render) return;
    assetCardRender = null;
    assetCommentOpen = null;
    assetCardListeners.forEach((listener) => listener());
  };
}
const subscribeAssetCard = (listener: () => void) => {
  assetCardListeners.add(listener);
  return () => { assetCardListeners.delete(listener); };
};
const noop = () => {};

// 받기 아이콘(오디오 머리줄 — Jay 2026-11-05 시안 ⑱)
const DOWNLOAD_ICON = (
  <svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M12 4v11" />
    <path d="m7 10 5 5 5-5" />
    <path d="M5 20h14" />
  </svg>
);

/** 카드 C 가 코멘트 그림 창을 여는가(Jay 2026-11-05 시안 ⑮) — 그림을 아는 허브의 이미지·영상만. 아니면 종전 작은 창. */
export function cardCommentOpensDrawing(g: Pick<Generation, "assets">): boolean {
  const type = g.assets?.[0]?.type;
  return hubHasFeature("comment_drawings_v1") && (type === "image" || type === "video");
}

interface Props {
  target: PreviewTarget;
  readOnly?: boolean;
  onClose: () => void;
  onOpenInBoard?: (genId: string) => void; // 결과물이면 '구성에서 보기'(구성탭 히스토리 트리)
  myId?: string; // 코멘트 그림 창의 '지난 코멘트'(내 것만 고치기·지우기)
  localHub?: boolean; // 로컬 허브 화면인가 — 아니면(서버 직결) 코멘트 그림 창에 비공개 입력을 두지 않는다
  cardActions?: PreviewCardActions; // 없으면 생성물에 Ctrl 카드 단추를 띄우지 않는다
}

/** 크게 보기에서 원본 위에 겹친 코멘트 그림 — 미디어가 실제 그려진 사각형(box)에 맞춘다. */
function PreviewDrawing({ view, box, onGone }: {
  view: CommentDrawingView; box: { left: number; top: number; width: number; height: number }; onGone: () => void;
}) {
  const state = useCommentDrawing(view.target, view.commentId, view.drawing);
  useEffect(() => {
    if (state.status === "gone") onGone();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state.status]);
  if (state.status === "unsupported") return <div className="cm-preview-layer" style={box}><div className="cm-view-note">{UNSUPPORTED_DRAWING}</div></div>;
  if (state.status !== "ok") return null;
  return (
    <div className="cm-preview-layer" style={box}>
      <StrokesCanvas items={state.items} width={view.drawing.width} height={view.drawing.height} maxPx={2048} />
    </div>
  );
}

// 크게 보기에서 받는 파일명 — 에셋은 이름에 이미 확장자가 있으니 그대로 쓰고, 생성물은 프롬프트
// 조각(확장자 없음)이라 URL 경로(쿼리 제거) 또는 타입 기본값으로 확장자를 붙인다. 경로 금지문자는 _.
// uniq: 같은 배치의 변형들은 프롬프트(name)가 전부 같아 파일명이 겹친다 → 지정 폴더 저장 시 서로
// 덮어씀. 생성물엔 고유 id(genId 앞 8자)를 접미사로 붙여 변형마다 다른 파일로 저장한다.
function previewDownloadName(url: string, name: string, type: string, uniq?: string): string {
  const base = (name || "download").replace(/[\\/:*?"<>|]+/g, "_").trim() || "download";
  if (/\.[a-z0-9]{2,4}$/i.test(base)) return base; // 에셋 파일명 — 확장자 있음(이미 고유)
  const m = url.split("?")[0].match(/\.([a-z0-9]{2,4})$/i);
  const ext = m ? m[1] : type === "video" ? "mp4" : type === "audio" ? "mp3" : "png";
  const suffix = uniq ? `-${uniq.slice(0, 8)}` : "";
  return `${base}${suffix}.${ext}`;
}

// 자리 표시 크기 = 원본이 놓일 크기. assets.css 의 `.media-preview-body img, video`(max 78vw × 74vh, contain)와 같은 상자에
// 썸네일 비율로 맞춘다 — 원본이 그 상자보다 크면(생성물 대부분) 원본이 와도 크기가 안 바뀐다.
// ponytail: 원본 치수를 모른다. 원본이 상자보다 작으면(옛 512px 생성물 등) 원본이 올 때 한 번 줄어든다. 썸네일 제 크기로
// 두면 반대로 흔한 경우(큰 원본)마다 커지며 튄다 — 목록 응답에 원본 치수가 실리면 그것으로 바꾼다.
export function fitPreviewBox(nw: number, nh: number, vw: number, vh: number, upscale = true): { w: number; h: number } {
  const k = Math.min((vw * 0.78) / nw, (vh * 0.74) / nh, upscale ? Infinity : 1);
  return { w: Math.round(nw * k), h: Math.round(nh * k) };
}

export function MediaPreview({ target, onClose, onOpenInBoard, myId = "", localHub = true, cardActions, readOnly = false }: Props) {
  const [pos, setPos] = useState({ x: 0, y: 0 }); // 화면 중앙 기준 오프셋
  const drag = useRef<{ ox: number; oy: number; sx: number; sy: number } | null>(null);
  const videoRef = useRef<HTMLVideoElement>(null); // 스페이스바 재생/일시정지용
  const audioRef = useRef<HTMLAudioElement>(null); // 오디오도 같은 Space 재생/정지
  // 같은 목록(items)이 넘어오면 ←/→ 로 그 안에서 이전·다음 미디어로 이동(생성·에셋 공통).
  const items = target.items;
  const [idx, setIdx] = useState(target.index ?? 0);
  // 다른 카드/에셋을 새로 열면(=target 교체) 인덱스를 그 시작 위치로 리셋.
  useEffect(() => {
    setIdx(target.index ?? 0);
  }, [target]);
  const cur = items && items[idx] ? items[idx] : target;
  // 결과 목록은 창의 위치를 물려받고, 여러 노드를 넘기는 목록은 현재 항목의 위치를 쓴다.
  const sceneId = cur.sceneId || target.sceneId;
  const cardId = cur.cardId || target.cardId;
  const canvas = sceneId && cardId && !sceneId.startsWith("@") && !target.viewOnlyCard ? { sceneId, cardId } : undefined;

  // '마지막으로 본' 표시 기록 — 미리보기에 그 항목이 실제로 표시된 순간에만.
  // ★target 이 막 바뀐 첫 패스에서는 위의 리셋 effect 가 아직 안 돌아 idx 가 옛 값이다.
  //   그때 기록하면 새 목록 + 옛 인덱스 = 엉뚱한 항목이 찍히므로 target.index 를 쓴다.
  const lastTargetRef = useRef<PreviewTarget | null>(null);
  const lastRecordedRef = useRef("");
  useEffect(() => {
    const fresh = lastTargetRef.current !== target;
    lastTargetRef.current = target;
    const effIdx = fresh ? target.index ?? 0 : idx;
    const item = items && items[effIdx] ? items[effIdx] : target;
    if (readOnly || !item.genId) return; // 에셋(파일) 미리보기 — 생성물이 아니라 기록 대상이 아니다
    const sceneId = item.sceneId || target.sceneId || "";
    const cardId = item.cardId || target.cardId || "";
    // 캔버스 씬은 카드까지, 캔버스 밖 칸(''·@team)은 씬 이름만 — 규칙 검증은 recordGenerationView 가 한다.
    const ctx = sceneId ? { sceneId, cardId } : null;
    const key = [sceneId, cardId, item.genId].join("|");
    if (lastRecordedRef.current === key) return; // 재렌더·프리페치로 다시 찍지 않는다
    lastRecordedRef.current = key;
    void recordGenerationView(item.genId, ctx);
  }, [target, idx, items, readOnly]);

  // 이웃(앞뒤) 이미지를 미리 브라우저 캐시에 받아둔다 → ←/→ 로 넘길 때 이미 받아둬서 즉시 표시(딜레이
  // 제거). 원본 화질 그대로 보여주되(다운로드는 필요할 때만), 디스크엔 안 쌓이고 브라우저 임시 캐시만 쓴다.
  useEffect(() => {
    if (!items || items.length < 2) return;
    for (const j of [idx + 1, idx - 1, idx + 2, idx - 2]) {
      const it = items[j];
      if (it && it.type === "image" && it.url) {
        const im = new Image();
        im.fetchPriority = "low"; // 지금 보는 이미지보다 낮은 우선순위 — 현재 표시와 대역폭 경쟁 방지
        im.src = it.url; // 원본 URL — 실제 표시와 같은 것이라 그때 캐시 히트로 즉시 뜬다
      }
    }
    // cleanup 없음 — img.src="" 는 진행 중 요청을 못 멈추고 오히려 문서 URL 재요청을 유발할 수 있어 뺀다.
    // 프리페치는 곧 볼 이미지라 완료돼도 낭비가 아니다(브라우저 캐시로 재사용). Image 객체는 곧 GC 된다.
  }, [items, idx]);

  // 원본이 오는 동안의 자리 표시 — 연 곳이 이미 띄운 썸네일(브라우저 캐시)을 원본이 놓일 크기로 먼저 깐다.
  // 원본은 Higgsfield CDN 에서 오고 첫 바이트까지 ~0.9초·영상은 2~3초(2026-09-20 실측)라 그동안 창이 비어 있었다.
  // 받는 시간은 그대로고 빈 화면만 없앤다. 썸네일이 없거나 못 읽으면 ph=null → 종전과 같은 화면.
  const [ph, setPh] = useState<{ url: string; w: number; h: number } | null>(null);
  const [readyUrl, setReadyUrl] = useState<string | null>(null); // 원본이 제 크기로 그려질 수 있게 된 url
  // 항목이 바뀌면 준비 표시를 바로 지운다 — A→B→A 로 돌아오면 A 의 img·video 는 새로 마운트되는데 옛 표시가
  // 남아 있으면 자리 표시가 곧장 걷힌다(Codex 리뷰). effect 가 아니라 렌더 중에 고쳐 한 프레임도 새지 않게.
  const [seenUrl, setSeenUrl] = useState(cur.url);
  // 우클릭 메뉴(프레임·이미지 캡쳐/저장 — Jay 2026-10-22). 다른 장으로 넘어가면 닫는다(메뉴는 연 장의 것이다).
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null);
  // 겹쳐 보는 코멘트 그림 — 그 생성물을 보는 동안만(다른 장으로 넘어가면 걷는다). 그림과 함께 연 크게 보기는 처음부터 겹친다.
  const [view, setView] = useState<CommentDrawingView | null>(target.drawing ?? null);
  // Ctrl 카드 단추 — 누르고 있는 동안 뜨고, 뜬 단추를 한 번 누르면(태그 입력·공유 메뉴) 그 장을 벗어나거나 단추 밖을 누를 때까지 남는다
  const [ctrlDown, setCtrlDown] = useState(false);
  const [cardPinned, setCardPinned] = useState(false);
  const [cardTagging, setCardTagging] = useState(false);
  if (seenUrl !== cur.url) {
    setSeenUrl(cur.url);
    setReadyUrl(null);
    setMenu(null);
    setCardPinned(false);
    setCardTagging(false);
    if (view && !previewShowsTarget(cur, view.target)) setView(null);
  }
  useEffect(() => {
    setView(target.drawing ?? null);
  }, [target]);
  const curItemRef = useRef(cur);
  curItemRef.current = cur;
  useEffect(() => {
    // 코멘트 창의 그림을 눌렀다 — 지금 그 대상(생성물 = genId, 어셋 = 경로·파일 주소)을 보고 있으면 받는다(받지 않으면 연 쪽이 크게 보기를 새로 연다)
    const onView = (e: Event) => {
      const detail = (e as CustomEvent<CommentDrawingView | undefined>).detail;
      if (!detail?.target || !previewShowsTarget(curItemRef.current, detail.target)) return;
      e.preventDefault();
      setView(detail);
    };
    window.addEventListener(APP_EVENTS.commentDrawingView, onView);
    return () => window.removeEventListener(APP_EVENTS.commentDrawingView, onView);
  }, []);
  const activeView = view && previewShowsTarget(cur, view.target) ? view : null;

  // ── 코멘트(생성물 c 키) — 앱이 있으면(cardActions) 작은 코멘트 창을 크게 보기 위 겹에 연다. 그 창의 [편집] = 앱의 그림 창(Jay 11-09,
  //  Ctrl 카드 C 와 같다). 앱 동작이 없는 곳만 종전대로 이 창의 코멘트 모드(그림을 아는 허브) ──
  const canComment = !readOnly && !!cur.genId && cur.type !== "audio" && (!!cardActions || hubHasFeature("comment_drawings_v1"));
  // 어셋 c = Ctrl 카드 C 와 같은 작은 코멘트 창(크게 보기 위 겹에 뜬다 — CommentPanel over-preview). 그 칸을 그린 화면이 여는 함수를 등록했을 때만
  const assetCommentRegistered = !!useSyncExternalStore(subscribeAssetCard, () => assetCommentOpen);
  const canAssetComment = !cur.genId && !!cur.assetPath && cur.type !== "audio" && assetCommentRegistered;
  const canAssetCommentRef = useRef(canAssetComment);
  canAssetCommentRef.current = canAssetComment;
  const [commenting, setCommenting] = useState(false);
  const commentingRef = useRef(false);
  commentingRef.current = commenting;
  const commentStartRef = useRef(0);
  const commentRequest = useRef(0);
  // 같은 대상으로 돌아와도 앞 장에서 누른 C는 만료된 상태다.
  useLayoutEffect(() => () => { commentRequest.current++; }, [cur.genId, cur.url, idx, canComment]);
  const openComment = () => {
    if (!canComment) return;
    if (cardActions && cur.genId) {
      const genId = cur.genId;
      const request = ++commentRequest.current;
      setMenu(null);
      if (liveGen?.id === genId) cardActions.onOpenComments(liveGen);
      else api.getGeneration(genId).then((g) => {
        if (request === commentRequest.current && g.id === genId) cardActions.onOpenComments(g);
      }).catch(() => {
        if (request === commentRequest.current) flashMsg("코멘트를 열지 못했습니다 — 생성물을 찾지 못했습니다");
      });
      return;
    }
    const v = videoRef.current;
    commentStartRef.current = v?.currentTime ?? 0;
    v?.pause(); // 코멘트 모드가 떠 있는 동안 크게 보기의 재생은 쉰다
    setMenu(null);
    setCommenting(true);
  };
  const openCommentRef = useRef(openComment);
  openCommentRef.current = openComment;
  const canCommentRef = useRef(canComment);
  canCommentRef.current = canComment;

  // ── Ctrl 카드 단추(Jay 2026-11-05 시안 ⑩·⑪) — 생성물은 격자 카드(GenerationCard), 어셋은 등록된 어셋 칸을 원본 위에 겹친다 ──
  useEffect(() => {
    const onDown = (e: KeyboardEvent) => { if (e.key === "Control") setCtrlDown(true); };
    const onUp = (e: KeyboardEvent) => { if (e.key === "Control") setCtrlDown(false); };
    const onBlur = () => setCtrlDown(false); // 창을 떠나면 keyup 이 안 온다
    window.addEventListener("keydown", onDown, true);
    window.addEventListener("keyup", onUp, true);
    window.addEventListener("blur", onBlur);
    return () => {
      window.removeEventListener("keydown", onDown, true);
      window.removeEventListener("keyup", onUp, true);
      window.removeEventListener("blur", onBlur);
    };
  }, []);
  const assetRender = useSyncExternalStore(subscribeAssetCard, () => assetCardRender);
  // 카드를 못 띄우는 대상(오디오·정보 창의 레퍼런스처럼 genId·assetPath 가 없는 것·카드 동작을 못 받은 곳)은 머리줄 ⤓ 로 받는다(Codex 묶음 리뷰 11-05)
  const cardAvailable = cur.type !== "audio" && (cur.genId ? !!cardActions : !!cur.assetPath && !!assetRender);
  const cardShown = (ctrlDown || cardPinned) && !commenting && cardAvailable;
  // 카드에 그릴 생성물 — 뜰 때 읽고, 앱이 생성물을 바꾸면(공유·태그·코멘트) 다시 읽는다
  const [cardGen, setCardGen] = useState<Generation | null>(null);
  const [genTick, setGenTick] = useState(0);
  const cardGenId = cardShown ? cur.genId : undefined;
  useEffect(() => {
    if (!cardGenId) return;
    let alive = true;
    api.getGeneration(cardGenId).then((g) => { if (alive) setCardGen(g); }).catch(() => {});
    return () => { alive = false; };
  }, [cardGenId, genTick]);
  useEffect(() => {
    if (!cardGenId) return;
    const bump = () => setGenTick((n) => n + 1);
    window.addEventListener(APP_EVENTS.libraryChanged, bump);
    window.addEventListener(APP_EVENTS.generationTagsSettled, bump);
    return () => {
      window.removeEventListener(APP_EVENTS.libraryChanged, bump);
      window.removeEventListener(APP_EVENTS.generationTagsSettled, bump);
    };
  }, [cardGenId]);
  const liveGen = cardGen && cardGen.id === cur.genId ? cardGen : null;
  // 크게 보기 아래 겹에 뜨는 창(폴더·작은 코멘트 창)은 크게 보기가 실제로 닫힌 뒤에 연다 — 닫기가 기록 뒤로가기(비동기)라 먼저 열면 꼬인다.
  //  정보 창은 닫지 않고 위에 띄운다(InfoPopup over-preview — 11-09 Jay)
  const afterCloseRef = useRef<(() => void) | null>(null);
  useEffect(() => () => {
    const then = afterCloseRef.current;
    if (then) setTimeout(then, 0);
  }, []);
  const leave = (then: () => void) => {
    afterCloseRef.current = then;
    onClose();
  };
  const thumb = cur.type === "audio" ? null : cur.thumb || null;
  // 그리기 전에(layout) — 격자가 이미 띄운 썸네일이면 바로 크기를 잡는다. onload 만 기다리면 첫 장면이 크기 없이(영상은 표지 256px,
  //  그림은 빈 작은 상자로) 그려졌다 커져 한 번 깜빡였다(11-06 Jay, 격리 크롬 5회 매번)
  useLayoutEffect(() => {
    setPh(null);
    if (!thumb) return;
    let alive = true;
    const im = new Image();
    const fit = () => {
      if (alive && im.naturalWidth && im.naturalHeight)
        setPh({ url: thumb, ...fitPreviewBox(im.naturalWidth, im.naturalHeight, window.innerWidth, window.innerHeight) });
    };
    im.onload = fit;
    im.src = thumb;
    if (im.complete) fit();
    return () => {
      alive = false;
    };
  }, [thumb]);
  // 영상은 실제 크기(재생 정보)가 오거나 150ms 가 지날 때까지 창을 투명하게 — 원본 치수를 몰라 썸네일로 키운 자리가 작은 영상에서
  //  한두 장면 떴다 줄어든다. 캐시된 영상의 재생 정보는 실측 11~43ms. opacity 라 초점은 그대로 받는다(11-06 Jay)
  //  shortcut: 고정 150ms — 목록이 영상의 실제 가로·세로를 넘기게 되면 숨김 없이 처음부터 제 크기로
  const [holdUrl, setHoldUrl] = useState<string | null>(null);
  useLayoutEffect(() => {
    if (cur.type !== "video" || !thumb) return setHoldUrl(null);
    const url = cur.url;
    setHoldUrl(url);
    const timer = window.setTimeout(() => setHoldUrl((held) => (held === url ? null : held)), 150);
    return () => window.clearTimeout(timer);
  }, [cur.url, cur.type, thumb]);
  const waiting = ph && ph.url === thumb && readyUrl !== cur.url ? ph : null;
  // 영상은 표지를 보여 주는 동안 **표지 크기**가 제 크기다(HTML 규격) — 재생 정보가 왔다고 고정 크기를 풀면 재생이 시작될
  // 때까지(자동 재생이 막히면 계속) 창이 썸네일 크기(256px)로 줄어든다(2026-09-20 브라우저 실측). 재생 정보가 오면 영상의
  // 실제 크기로 바꿔 잡고(CSS 가 냈을 크기 = 상자보다 크면 맞추고 작으면 그대로), 실제로 재생이 시작되면 CSS 에 돌려준다.
  const [videoBox, setVideoBox] = useState<{ url: string; w: number; h: number } | null>(null);
  // 원본 받는 중(Jay 11-09 시안 A2) — 썸네일이 깔린 동안 흐림 + 도는 링. 영상은 첫 장면이 준비되면(loadeddata) 걷는다 —
  //  재생 시작(playing)을 기다리면 자동 재생이 막힌 영상에서 링이 계속 돈다
  const [dataUrl, setDataUrl] = useState<string | null>(null);
  const videoLoading = cur.type === "video" && !!thumb && dataUrl !== cur.url;
  const videoSize =
    !thumb || readyUrl === cur.url ? undefined : videoBox && videoBox.url === cur.url ? videoBox : waiting;

  // Esc → 자기만 닫는다(맨 위 겹 — lib/useEscapeClose. 떠 있는 동안 뒤 화면의 단축키도 쉰다).
  const layer = useEscapeClose(onClose, true, true, true);
  useEscapeClose(() => setMenu(null), !!menu, true, true); // 메뉴가 떠 있으면 Esc 는 메뉴만 닫는다(나중에 켜진 겹이 위)
  // Ctrl 카드의 태그 입력(T)도 한 겹 — 크게 보기가 잡는 단계에서 Esc 를 먼저 가져가 입력창의 Esc 에 창 전체가 닫혔다(11-09 Jay).
  //  크게 보기 칸의 입력에는 워크스페이스 명령(처리 중 닫기 막음)이 없어 여기서 바로 닫아도 입력창의 Esc 와 같다
  useEscapeClose(() => setCardTagging(false), cardTagging && cardShown, true, true);
  // 막이 있는 창 — 초점을 창(뿌리)에 둔다(lib/keyGate '모달의 초점'). 단추가 아니라 뿌리라 Space·Enter 는 전처럼 아래 리스너가 받는다
  //  (재생/정지). 뒤 격자의 초점 카드는 격자가 따로 쥐고 있어 그대로고, 닫으면 초점은 연 자리(격자)로 돌아간다.
  const boxRef = useRef<HTMLDivElement>(null);
  // 크게 보기 위에 뜬 어셋 코멘트 창(CommentPanel over-preview)도 이 영역이다 — 빼면 그 창의 Tab 이 크게 보기로 끌려갔다(배포 전 리뷰 L4-03).
  //  그 창은 키 겹이 아닌 채 뒤를 조작하는 부품이라(lib/keyGate 머리말) 따로 모달로 올리지 않고 여기 뿌리로 넣는다.
  //  닫힐 때는 뺀다 — 넣은 채 닫히면 코멘트 입력칸에 있던 초점을 연 자리(격자)로 가져갔다(전엔 입력칸에 남았다). 이 정리는 아래
  //  useModalFocus 의 정리보다 먼저 돈다(효과는 선언 순서대로 걷힌다).
  const closingRef = useRef(false);
  useEffect(() => {
    closingRef.current = false;
    return () => { closingRef.current = true; };
  }, []);
  useModalFocus(() => [boxRef.current, closingRef.current ? null : document.querySelector<HTMLElement>(".cmt-panel.over-preview")]);
  // 메뉴도 막이 있는 겹이다 — 떠 있는 동안 Tab 은 메뉴 안에서 돌고, 닫히면 초점이 연 자리로 돌아간다(키보드로 쓸 수 있게 — Codex 검토 10-22)
  const menuRef = useRef<HTMLDivElement>(null);
  useModalFocus(menuRef, !!menu);
  useEffect(() => {
    // 크게 보기는 정보팝업/그리드 위에 떠 있으므로 키를 캡처 단계에서 먼저 가로챈다.
    // ←/→ → 목록 내 이동(뒤 그리드 포커스 이동과 충돌 방지).
    const onKey = (e: KeyboardEvent) => {
      if (commentingRef.current) return; // 코멘트 모드가 떠 있으면 키는 그 창의 것(방향키·Space 가 아래로 새지 않게)
      if (!isTopLayer(layer)) return; // 위에 뜬 겹(정보 창·S 선택 창·우클릭 메뉴)의 키 — 잡는 단계라 여기서 먼저 가져가면 그 창이 못 쓴다
      if (e.altKey && e.key.startsWith("Arrow")) return; // Alt+←/→ 는 브라우저의 뒤로/앞으로(격자와 같다 — 56회차)
      if (e.key.toLowerCase() === "c" && !e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey && (canCommentRef.current || canAssetCommentRef.current)) {
        const t = e.target instanceof Element ? e.target : null;
        if (t?.closest("input, textarea, select, [contenteditable]")) return;
        e.preventDefault();
        e.stopPropagation();
        if (canCommentRef.current) openCommentRef.current();
        else assetCommentOpen?.(curItemRef.current);
        return;
      }
      if (items && items.length > 1 && (e.key === "ArrowLeft" || e.key === "ArrowRight")) {
        const t = e.target instanceof Element ? e.target : null;
        if (t?.closest("input, textarea, select, [contenteditable]")) return; // 글자 입력(Ctrl 카드 태그 등)의 ←/→ 는 커서 이동(Codex 묶음 리뷰 11-05)
        e.preventDefault();
        e.stopPropagation();
        setIdx((i) => {
          const n = e.key === "ArrowLeft" ? i - 1 : i + 1;
          return Math.max(0, Math.min(items.length - 1, n));
        });
      } else if (e.code === "Space" || e.key === " " || e.key === "Enter") {
        // 스페이스바 → 재생/일시정지(네이티브 controls 는 포커스가 있어야만 먹으므로 직접 처리).
        // 단 **이 창 안의** 버튼·입력에 포커스가 있으면 그 요소의 기본 동작(클릭/입력)을 살린다(capture 로 가로채지 않음).
        //  창 밖(뒤 화면)의 단추에 초점이 남아 있을 때는 이 창이 키를 갖는다 — 넘기면 Space·Enter 가 그 단추(이 창을 연 썸네일)를
        //  다시 눌러 보던 장이 처음 것으로 돌아가고, 기록이 한 겹 더 쌓여 Esc 가 두 번 필요했다(2026-10-10 실측 3/3).
        const t = e.target instanceof Element ? e.target : null;
        // 우클릭 메뉴(.preview-menu — body 에 그려진다)의 줄도 이 창 안의 단추다(Enter·Space = 그 줄 실행 — Codex 검토 10-22)
        //  위에 뜬 어셋 코멘트 창(.cmt-panel.over-preview)의 단추도 그 창의 것이다(배포 전 리뷰 L4-03)
        if (t?.closest(".media-preview, .preview-menu, .cmt-panel.over-preview") && t.closest("button, a, input, textarea, select, audio, [role=button], [contenteditable]")) return;
        if (t?.closest("input, textarea, select, [contenteditable]")) return; // 글자 입력(코멘트 패널 등)은 그대로
        e.preventDefault();
        e.stopPropagation();
        const v = videoRef.current ?? audioRef.current;
        if (!v || e.key === "Enter" || e.repeat) return; // 길게 눌린 Space 는 막기만 — 재생/정지가 반복마다 뒤집힌다(조작 규칙 38)
        if (v.paused) void v.play().catch(() => {});
        else v.pause();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [items, layer]);

  // 머리(제목·닫기·받기)가 화면 안에 남게 — 끌어 옮긴 뒤 브라우저를 확대하거나 창을 줄이면 머리가 화면 밖에 남아 다시 잡을 수 없었다(51회차).
  //  이 창은 가운데 기준 오프셋이라, 왼쪽 위 자리로 바꿔 keepHeadReachable(다른 떠 있는 창과 같은 규칙)에 맞춘 뒤 되돌린다.
  const reachable = (x: number, y: number) => {
    const box = boxRef.current;
    if (!box) return { x, y };
    const left = window.innerWidth / 2 - box.offsetWidth / 2 + x;
    const top = window.innerHeight / 2 - box.offsetHeight / 2 + y;
    const kept = keepHeadReachable(left, top, box.offsetWidth);
    return { x: x + kept.x - left, y: y + kept.y - top };
  };
  useEffect(() => {
    const fit = () => setPos((p) => {
      const next = reachable(p.x, p.y);
      return next.x === p.x && next.y === p.y ? p : next;
    });
    window.addEventListener("resize", fit);
    return () => window.removeEventListener("resize", fit);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const onDragStart = (e: React.PointerEvent) => {
    drag.current = { ox: pos.x, oy: pos.y, sx: e.clientX, sy: e.clientY };
    addWindowPointerDrag(onDragMove, onDragEnd);
  };
  const onDragMove = (e: PointerEvent) => {
    const d = drag.current;
    if (!d) return;
    setPos(reachable(d.ox + (e.clientX - d.sx), d.oy + (e.clientY - d.sy)));
  };
  const onDragEnd = () => {
    drag.current = null;
    removeWindowPointerDrag(onDragMove, onDragEnd);
  };

  // ── 우클릭: 메뉴 · Ctrl = 바로 캡쳐 · Ctrl+Shift = 바로 저장 · Shift·Alt = 브라우저 원래 메뉴 ──
  //  Shift 가 확실한 길이다 — 윈도 크롬은 메뉴가 떠 있을 때 Alt 키가 눌리면 메뉴를 닫는다(Chromium menu_controller.cc). Alt 를 누른 채면
  //  자동 반복이 들어와 뜬 메뉴가 바로 사라졌다(Jay 2026-10-22). Alt 도 막지는 않는다(빨리 떼면 남는다).
  //  클립보드·저장 창은 누른 자리에서 부른다(lib/mediaCapture 머리말 — 사용자 동작이 식기 전에).
  const isVideo = cur.type === "video";
  const mediaPng = () => isVideo
    ? (videoRef.current ? videoFramePng(videoRef.current) : Promise.reject(new Error("no video")))
    : imagePng(cur.url, cur.name);
  const captureMedia = () => {
    setMenu(null);
    void copyPng(mediaPng()).then((result) => flashMsg(
      result === "ok" ? (isVideo ? "프레임을 클립보드에 담았습니다" : "이미지를 클립보드에 담았습니다")
        : result === "media" ? "캡쳐하지 못했습니다 — 원본을 불러오지 못했습니다"
          : "캡쳐하지 못했습니다 — 브라우저가 클립보드를 막았습니다",
    ));
  };
  const saveMedia = () => {
    setMenu(null);
    const fileName = previewDownloadName(cur.url, cur.name, cur.type, cur.genId);
    // 영상은 지금 장면(PNG — 이름 끝에 그 시각), 이미지는 원본 그대로(생성물이면 허브가 각인해 준다 — 다운로드와 같다)
    const name = isVideo ? `${fileName.replace(/\.[^.]+$/, "")}_${(videoRef.current?.currentTime ?? 0).toFixed(2)}s.png` : fileName;
    const image = (url: string) => fetchBlob(url, fileName, cur.genId).then(data => data ?? Promise.reject(new Error("fetch failed")));
    // 파일 선택 창과 현재 프레임은 클릭 시점에 잡고, 허브 저장이 끝나야 파일 쓰기를 허용한다.
    const blob = isKtResult(cur.url)
      ? isVideo ? Promise.all([saveKtResult(cur.url), mediaPng()]).then(([, frame]) => frame) : saveKtResult(cur.url).then(image)
      : isVideo ? mediaPng() : image(cur.url);
    void saveBlobAs(blob, name).then((result) => {
      if (result === "failed") flashMsg("저장하지 못했습니다 — 원본을 불러오지 못했거나 파일을 쓰지 못했습니다");
      else if (result !== "cancelled") flashMsg(`저장했습니다: ${name}`);
    });
  };
  // 겹칠 상자 = 미디어가 실제 그려진 사각형(contain — 레터박스 빼고). 크기가 바뀌면 다시 잰다.
  const bodyRef = useRef<HTMLDivElement>(null);
  const [drawBox, setDrawBox] = useState<{ left: number; top: number; width: number; height: number } | null>(null);
  useLayoutEffect(() => {
    const body = bodyRef.current;
    if (!(activeView || cardShown) || !body) {
      setDrawBox(null);
      return;
    }
    const el = cur.type === "video" ? videoRef.current : body.querySelector<HTMLImageElement>("img:not(.media-preview-ph)");
    if (!el) return;
    const measure = () => {
      const nw = el instanceof HTMLVideoElement ? el.videoWidth : el.naturalWidth;
      const nh = el instanceof HTMLVideoElement ? el.videoHeight : el.naturalHeight;
      const r = el.getBoundingClientRect();
      const b = body.getBoundingClientRect();
      if (!nw || !nh || !r.width || !r.height) {
        setDrawBox(null);
        return;
      }
      const k = Math.min(r.width / nw, r.height / nh);
      setDrawBox({ left: r.left - b.left + (r.width - nw * k) / 2, top: r.top - b.top + (r.height - nh * k) / 2, width: nw * k, height: nh * k });
    };
    measure();
    const ro = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
    ro?.observe(el);
    el.addEventListener("load", measure);
    el.addEventListener("loadedmetadata", measure);
    return () => {
      ro?.disconnect();
      el.removeEventListener("load", measure);
      el.removeEventListener("loadedmetadata", measure);
    };
  }, [activeView, cardShown, cur.url, cur.type, readyUrl]);
  // 영상 그림은 그 시각으로 옮기고 멈춘다
  useEffect(() => {
    const v = videoRef.current;
    const at = activeView?.drawing.time_sec;
    if (!v || at == null) return;
    const go = () => {
      v.pause();
      v.currentTime = at;
    };
    if (v.readyState >= 1) {
      go();
      return;
    }
    v.addEventListener("loadedmetadata", go, { once: true });
    return () => v.removeEventListener("loadedmetadata", go);
  }, [activeView, cur.url]);

  const onMediaContextMenu = (e: React.MouseEvent) => {
    // 전체 화면 영상 위에는 앱 메뉴가 안 보인다(그 영상만 그려진다) — 그때의 그냥 우클릭은 브라우저 메뉴로 둔다
    if (cur.type === "audio" || e.altKey || (e.shiftKey && !e.ctrlKey) || (document.fullscreenElement && !e.ctrlKey)) return;
    e.preventDefault();
    if (e.ctrlKey && e.shiftKey) saveMedia();
    else if (e.ctrlKey) captureMedia();
    else setMenu({ x: e.clientX, y: e.clientY });
  };

  return (
    <div className="preview-backdrop" onMouseDown={onClose}>
      <div
        ref={boxRef}
        className="media-preview"
        style={{ transform: `translate(calc(-50% + ${pos.x}px), calc(-50% + ${pos.y}px))`, ...(holdUrl === cur.url ? { opacity: 0 } : null) }}
        onMouseDown={(e) => e.stopPropagation()}
        onPointerDown={(e) => {
          // 붙어 있던 카드 단추는 단추 밖을 누르면 걷는다
          if (cardPinned && !(e.target instanceof Element && e.target.closest(".mp-card-layer, .s-pick"))) setCardPinned(false);
        }}
      >
        <header className="info-head" onPointerDown={onDragStart}>
          <span className="info-title" title={cur.name}>
            {cur.type === "video" ? "▶ " : cur.type === "audio" ? "🎵 " : "🖼 "}
            {cur.name}
            {items && items.length > 1 && (
              <span className="preview-count">
                {" "}
                {idx + 1}/{items.length}
              </span>
            )}
          </span>
          {/* 머리줄 = [Edit] [History] 만(Jay 2026-11-05 시안 ⑩) — 코멘트 C·다운로드는 Ctrl 카드 단추에 있다(카드를 못 띄우면 ⤓ 만 여기) */}
          <div className="preview-head-actions">
            {/* 수정 단추는 결과 종류에 맞는 것 하나만(오디오는 없음) — 생성 정보 창과 같은 규칙(Jay 2026-10-28) */}
            {!readOnly && (cur.type === "image" || isVideo) && cur.genId && (
              <button
                className="lin-board-btn preview-edit-btn"
                title={isVideo ? "영상 프레임 위에 펜·도형으로 표시해 수정 지시" : "이미지 위에 펜·도형으로 표시해 수정 지시 (Seedream)"}
                onClick={() => {
                  window.dispatchEvent(
                    new CustomEvent(APP_EVENTS.partialEdit, {
                      detail: { genId: cur.genId, mode: isVideo ? "video" : "image", ...canvas },
                    }),
                  );
                  onClose();
                }}
              >
                🖌 Edit
              </button>
            )}
            {/* 업스케일 — 수정과 같은 줄·같은 대상(생성 결과 이미지·영상). 결과는 새 카드(시안 v3, Jay 2026-11-20) */}
            {!readOnly && (cur.type === "image" || isVideo) && cur.genId && (
              <button
                className="lin-board-btn preview-upscale-btn"
                title={isVideo ? "영상을 더 높은 해상도로 — 결과는 새 카드" : "이미지를 더 큰 크기로 — 결과는 새 카드"}
                onClick={() => {
                  // 캔버스에서 연 크게 보기면 그 카드도 싣는다 — 결과가 그 카드의 '생성 결과'에 쌓인다(Jay 11-20). 캔버스 밖 칸('' · @team)은 없음
                  window.dispatchEvent(
                    new CustomEvent(APP_EVENTS.upscale, { detail: { genId: cur.genId, mode: isVideo ? "video" : "image", ...canvas } }),
                  );
                  onClose();
                }}
              >
                ⤢ Upscale
              </button>
            )}
            {/* 계보 트리 — 오디오도 둔다(11-06 한 번 뺐다가 Jay 가 되돌림) */}
            {onOpenInBoard && cur.genId && (
              <button
                className="lin-board-btn preview-board-btn"
                title="구성탭에서 원본 → 파생 트리로 한눈에 보기"
                onClick={() => onOpenInBoard(cur.genId!)}
              >
                ⧉ History
              </button>
            )}
            {/* 카드를 못 띄우는 대상만 받기(시안 ⑱ — 오디오 포함). 카드가 뜨는 이미지·영상은 그 ⤓ 로 받는다 */}
            {!cardAvailable && (
              <button
                className="lin-board-btn preview-dl-btn"
                title="다운로드"
                aria-label="다운로드"
                onClick={() => {
                  // 생성물은 허브가 정한 이름(프로젝트_폴더_종류_작업자_번호)으로 받는다 — 아래 이름은 그것을 못 받았을 때와 에셋의 것
                  const name = previewDownloadName(cur.url, cur.name, cur.type, cur.genId);
                  return cur.genId ? downloadGeneration(cur.url, cur.genId, name) : downloadOne(cur.url, name);
                }}
              >
                {DOWNLOAD_ICON}
              </button>
            )}
          </div>
          <button className="assets-x" onClick={onClose} title="닫기">
            <CloseIcon />
          </button>
        </header>
        <div className="media-preview-body" ref={bodyRef} onContextMenu={onMediaContextMenu}>
          {cur.type === "video" ? (
            <video
              ref={videoRef}
              key={cur.url}
              src={cur.url}
              poster={thumb ?? undefined}
              className={videoLoading ? "is-loading" : undefined}
              onLoadedData={() => setDataUrl(cur.url)}
              style={videoSize ? { width: videoSize.w, height: videoSize.h } : undefined}
              onLoadedMetadata={(e) => {
                const v = e.currentTarget;
                if (thumb && v.videoWidth && v.videoHeight)
                  setVideoBox({ url: cur.url, ...fitPreviewBox(v.videoWidth, v.videoHeight, window.innerWidth, window.innerHeight, false) });
                setHoldUrl(null); // 실제 크기가 왔다 — 이제 보인다
              }}
              onPlaying={() => setReadyUrl(cur.url)}
              controls
              autoPlay
              loop
            />
          ) : cur.type === "audio" ? (
            // 열자마자 재생(영상과 같다 — Jay 2026-10-28 "더블클릭하면 재생"). key = ←/→ 로 넘기면 새 것을 처음부터
            <audio ref={audioRef} key={cur.url} src={cur.url} controls autoPlay preload="metadata" />
          ) : thumb ? (
            <div className="media-preview-stack">
              {waiting && (
                <img
                  className="media-preview-ph is-loading"
                  src={waiting.url}
                  alt=""
                  aria-hidden="true"
                  draggable={false}
                  style={{ width: waiting.w, height: waiting.h }}
                />
              )}
              {/* 항목마다 새 img — 앞 장이 남아 새 자리 표시를 가리지 않게 */}
              <img
                key={cur.url}
                src={cur.url}
                alt={cur.name}
                draggable={false}
                onLoad={() => setReadyUrl(cur.url)}
              />
            </div>
          ) : (
            // 썸네일을 안 넘기는 곳(Assets·레퍼런스·정보 팝업)은 종전 마크업 그대로
            <img src={cur.url} alt={cur.name} draggable={false} />
          )}
          {/* 받은 양은 그림·영상 요소가 알려 주지 않아 도는 링(진행률 없음) */}
          {(videoLoading || (cur.type === "image" && waiting)) && <LoadRing pct={null} label="불러오는 중" />}
          {activeView && drawBox && <PreviewDrawing view={activeView} box={drawBox} onGone={() => setView(null)} />}
          {activeView && (
            <div className="cm-viewing">
              💬 <b>{activeView.author || "팀원"}</b>
              {activeView.drawing.kind === "video" && <span>· {secLabel(activeView.drawing.time_sec)}</span>}
              <button type="button" onClick={() => setView(null)}>끄기</button>
            </div>
          )}
          {/* Ctrl 카드 단추 — 카드의 그림은 감추고(assets.css .mp-card-layer) 단추만 원본 위에. 단추 밖 누름은 원본으로 간다(Ctrl+우클릭 캡쳐 그대로) */}
          {cardShown && drawBox && (
            <div className={"mp-card-layer" + (isVideo ? " is-video" : "")} style={drawBox} onPointerDown={() => setCardPinned(true)}>
              {cur.genId ? (
                liveGen && cardActions && (
                  <GenerationCard
                    gen={liveGen}
                    tab={(cur.sceneId ?? target.sceneId) === TEAM_SCOPE ? "team" : "my"}
                    layout="grid"
                    {...cardActions}
                    onRegenerate={canvas && cardActions.onSceneRegenerate
                      ? (g) => cardActions.onSceneRegenerate!(g, canvas) : cardActions.onRegenerate}
                    editingField={cardTagging ? "tag" : null}
                    onRequestEdit={(_, field) => setCardTagging(field === "tag")}
                    onEditDone={() => setCardTagging(false)}
                    // C = 작은 코멘트 창을 크게 보기 위 겹에(크게 보기는 둔다) — 그 창의 [편집] = 그림 창(Jay 11-09)
                    onOpenComments={(g) => cardActions.onOpenComments(g)}
                    onInfo={(info) => cardActions.onInfo(info.kind === "generation" ? { ...info, ...canvas } : info)} // 크게 보기는 둔 채 정보 창을 위에(11-09 Jay)
                    menuScope="preview" // 뒤 격자의 같은 생성물 카드와 S 선택 창을 가른다(11-09 Jay: 워크스페이스·공유 탭 S 무반응)
                    onOpenFolder={cardActions.onOpenFolder && ((g) => leave(() => cardActions.onOpenFolder!(g)))}
                    onShowHistory={onOpenInBoard && ((g) => onOpenInBoard(g.id))} // 머리줄 [History] 와 같은 길
                    onSetSource={noop}
                    onRestore={noop}
                    onPreview={noop}
                  />
                )
              ) : (
                assetRender?.(cur, { width: drawBox.width, height: drawBox.height }, cardTagging, setCardTagging)
              )}
            </div>
          )}
        </div>
        {/* 코멘트 모드 — 창이 transform 이라 body 로 그린다. 여기(창 안)에 두어 누름이 뒤 막(닫기)으로 가지 않는다. */}
        {commenting && cur.genId && createPortal(
          <CommentDrawModal
            target={{ kind: "generation", genId: cur.genId }}
            type={isVideo ? "video" : "image"}
            url={cur.url}
            thumb={thumb}
            name={cur.name}
            myId={myId}
            startTime={commentStartRef.current}
            allowPrivate={localHub}
            onClose={() => setCommenting(false)}
            onSaved={() => setGenTick((n) => n + 1)}
          />,
          document.body,
        )}
        {/* 창(.media-preview)이 transform 이라 그 안의 fixed 는 창 기준이 된다 — body 로 옮겨 그린다. 바깥 누름은 메뉴만 닫는다. */}
        {menu && createPortal(
          <div
            className="preview-menu-catcher"
            onMouseDown={(e) => { e.stopPropagation(); setMenu(null); }}
            onContextMenu={(e) => { e.preventDefault(); setMenu(null); }}
          >
            <div
              ref={menuRef}
              className="preview-menu"
              role="menu"
              style={{ left: Math.max(4, Math.min(menu.x, window.innerWidth - 244)), top: Math.max(4, Math.min(menu.y, window.innerHeight - 84)) }}
              onMouseDown={(e) => e.stopPropagation()}
              onKeyDown={(e) => {
                if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
                e.preventDefault();
                const rows = [...e.currentTarget.querySelectorAll<HTMLButtonElement>(".preview-menu-item")];
                const at = rows.indexOf(document.activeElement as HTMLButtonElement);
                rows[(at + (e.key === "ArrowDown" ? 1 : rows.length - 1)) % rows.length]?.focus();
              }}
            >
              <button type="button" role="menuitem" className="preview-menu-item" onClick={captureMedia} autoFocus>
                <CopyIcon />
                <span>{isVideo ? "프레임 캡쳐" : "이미지 캡쳐"}</span>
                <kbd>Ctrl+우클릭</kbd>
              </button>
              <button type="button" role="menuitem" className="preview-menu-item" onClick={saveMedia}>
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="M12 4v11" />
                  <path d="M7 10l5 5 5-5" />
                  <path d="M5 20h14" />
                </svg>
                <span>{isVideo ? "프레임 저장" : "이미지 저장"}</span>
                <kbd>Ctrl+Shift+우클릭</kbd>
              </button>
            </div>
          </div>,
          document.body,
        )}
      </div>
    </div>
  );
}
