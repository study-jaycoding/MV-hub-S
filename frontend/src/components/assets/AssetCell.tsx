import { askNotice } from "../../lib/askConfirm";
// Assets 그리드/리스트의 단일 셀(메모이제이션) — 미디어 썸네일 + 호버 오버레이 + S·T·C 상태줄.
// 핸들러는 path 인자를 받는 안정 참조로만 받아 React.memo 가 변화 없는 셀을 건너뛴다.
import { memo, useEffect, useRef, useState } from "react";
import { api } from "../../api";
import { downloadOne } from "../../lib/download";
import { flashMsg } from "../../lib/flash";
import { useT } from "../../lib/i18n";
import { reportSourceLocationError } from "../../lib/sourceLocationFeedback";
import { TagEditor } from "../TagEditor";
import { InfoIcon } from "../common/ViewIcons";
import { LastViewedBadge } from "../scene/LastViewedBadge";
import type { AssetMeta, AssetNode, InfoTarget } from "../../types";
import { assetCellThumbPx } from "./assetsViewModel";

export const AssetCell = memo(function AssetCell({
  project,
  node,
  folderLabel,
  idx,
  layout,
  scale,
  fit,
  selected,
  focused,
  lastViewed,
  deactivated,
  selectedCount,
  meta,
  editingTag,
  tagEditing,
  tagResetSignal,
  onS,
  onT,
  onC,
  onTagsReplace,
  onBulkTagAdd,
  onBulkTagRemove,
  onTagCancel,
  onInfo,
  onExportDrag,
  onCopyFiles,
  boxW,
  boxH,
}: {
  project: string;
  node: AssetNode;
  folderLabel?: string;
  idx: number;
  layout: "grid" | "list";
  scale: number;
  fit: "cover" | "contain";
  selected: boolean;
  focused: boolean;
  lastViewed?: boolean;
  deactivated?: boolean; // 비활성(회색) 표시 — d 키. 색만 회색, 크기 유지(히스토리와 달리 축소 안 함)
  selectedCount?: number; // 이 카드가 다중선택에 포함될 때 N(에디터에 '선택 N개에 적용' 표시)
  meta: AssetMeta;
  editingTag: boolean;
  tagResetSignal?: number; // 저장 실패 뒤 메타를 서버 값으로 되돌릴 때마다 오른다 — 열려 있는 태그 편집기의 칩도 되돌린다
  tagEditing?: boolean; // 다중선택 태그 편집 활성 — 선택된 비포커스 카드에 읽기전용 스트립 표시
  onS: (path: string) => void;
  onT: (path: string) => void; // 태그 인라인 편집 시작(생성카드 T 버튼과 동일 · 키보드 #와 같은 경로)
  onC: (path: string) => void;
  onTagsReplace: (path: string, tags: string[], previous: string[]) => void; // 이 카드의 태그를 이 집합으로(previous = 조작 직전 칩)
  onBulkTagAdd: (path: string, names: string[]) => void; // 다중선택 시 추가를 선택 전체에 적용
  onBulkTagRemove: (path: string, names: string[]) => void; // 다중선택 시 ×해제를 선택 전체에(공통 삭제)
  onTagCancel: () => void;
  onInfo: (t: InfoTarget) => void;
  // 본체 드래그 시작 → 부모가 선택 전체의 원본 파일 전달과 내부 드래그를 처리한다.
  onExportDrag: (path: string, event: React.DragEvent) => void;
  // 다중 선택 복사 → 선택한 원본 이미지들을 OS 클립보드(파일 목록)에 올림(부모가 선택 전체를 앎)
  //  돌려주는 값 = 올리려던 수와 실제로 올라간 수(서버가 상한·미디어 아님으로 덜 올릴 수 있다)
  onCopyFiles?: (path: string) => Promise<{ asked: number; copied: number }>;
  // Masonry 칸 크기(px, Jay 2026-10-30) — 주면 그 크기 칸에 그림이 남은 높이를 채운다(아래 색 막대·태그 편집은 그 밑). 숫자 둘로(memo 유지)
  boxW?: number;
  boxH?: number;
}) {
  const t = useT();
  const videoRef = useRef<HTMLVideoElement>(null);
  const audioRef = useRef<HTMLAudioElement>(null);
  const cellRef = useRef<HTMLDivElement>(null);
  const url = api.assetFileUrl(project, node.path);
  const isVideo = node.type === "video";
  const isAudio = node.type === "audio";
  const isList = layout === "list";
  const masonry = !isList && boxW !== undefined && boxH !== undefined;
  // 썸네일 요청 폭 버킷 — 셀 표시폭(≈180~200*scale)×DPR 이 256 이하면 256, 아니면 512. 1x 디스플레이·
  // 작은 줌에선 512 가 과해 256 으로 디코딩 메모리 1/4. 레티나·큰 줌에선 512 유지(화질 무손실). Masonry 는 넓은 칸이 있어 512.
  //  크게 보기의 자리 표시가 같은 주소를 쓰도록 계산은 assetCellThumbPx 하나로 같이 쓴다.
  const thumbPx = assetCellThumbPx(scale, isList, masonry);
  // 이미지는 리사이즈 썸네일로(풀해상도 디코딩 렉 방지). 영상/오디오는 원본 사용.
  // node.version(수정시각 나노초+크기)을 붙여 원본이 같은 이름으로 바뀌면 새 썸네일을 불러온다.
  const imgSrc = node.type === "image" ? api.assetThumbUrl(project, node.path, thumbPx, node.version) : url;
  // 영상 포스터 — ffmpeg 첫 프레임(서버 캐시). 내 작업 라이브러리처럼 poster 로 깔면 preload=none 이라
  // 원본 로딩 없이 선명한 썸네일이 뜬다(포스터 실패 시 poster 만 비고 재생은 정상).
  const posterSrc = isVideo ? api.assetThumbUrl(project, node.path, thumbPx, node.version) : undefined;
  // 영상 poster 는 <img loading="lazy"> 혜택이 없어 폴더 전환 즉시 전부 요청된다(썸네일 폭주).
  // → 뷰포트에 들어올 때만 poster 를 붙여 초기 요청을 줄인다(이미지는 이미 lazy 라 대상 아님).
  const [nearView, setNearView] = useState(false);
  useEffect(() => {
    if (!isVideo || nearView) return; // 영상만·한 번 보이면 관찰 종료
    const el = cellRef.current;
    if (!el || typeof IntersectionObserver === "undefined") {
      setNearView(true); // 미지원 환경은 그냥 즉시 로드(기능 저하 방지)
      return;
    }
    const io = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) {
          setNearView(true);
          io.disconnect();
        }
      },
      { rootMargin: "300px" }, // 화면 300px 전부터 미리 로드(스크롤 시 pop-in 완화)
    );
    io.observe(el);
    return () => io.disconnect();
  }, [isVideo, nearView]);

  // list: 행 높이를 슬라이더로 고정(메인 라이브러리식) → 썸네일이 행 높이를 꽉 채우는 정사각.
  // grid: padding-bottom 트릭으로 정사각.
  const rowH = Math.round(200 * scale); // 리스트 행 높이(=썸네일 한 변)
  const cellStyle: React.CSSProperties | undefined = isList ? { height: rowH } : masonry ? { width: boxW, height: boxH } : undefined;
  const mediaStyle: React.CSSProperties = isList
    ? { width: rowH, height: "100%" } // 셀 높이(rowH)를 꽉 채우는 정사각
    : masonry ? { position: "relative" } // 칸(.asset-cell.masonry — 세로 flex)의 남은 높이를 채운다(assets.css)
    : { position: "relative", width: "100%", height: 0, paddingBottom: "100%", boxSizing: "content-box" };
  const fillStyle: React.CSSProperties = isList
    ? { width: "100%", height: "100%", objectFit: fit }
    : { position: "absolute", inset: 0, width: "100%", height: "100%", objectFit: fit };

  const stopHoverPlay = () => {
    const m = videoRef.current || audioRef.current;
    if (m) {
      m.pause();
      m.currentTime = 0;
    }
  };
  // 마우스를 올린 채 창을 떠나면(Alt+Tab·탭 전환) mouseleave 가 오지 않는다 — 소리가 있는 오디오가 다른 화면에서도 계속 났다.
  //  올려 둔 동안만 창의 blur·숨김을 듣는다(셀마다 늘 듣지 않는다). 건 것을 그대로 떼려고 함수를 ref 에 둔다.
  const unhookAway = useRef<(() => void) | null>(null);
  const hookAway = () => {
    if (unhookAway.current) return;
    const onHidden = () => { if (document.hidden) stopHoverPlay(); };
    window.addEventListener("blur", stopHoverPlay);
    document.addEventListener("visibilitychange", onHidden);
    unhookAway.current = () => {
      window.removeEventListener("blur", stopHoverPlay);
      document.removeEventListener("visibilitychange", onHidden);
      unhookAway.current = null;
    };
  };
  useEffect(() => () => unhookAway.current?.(), []); // 올려 둔 채 셀이 사라져도(스크롤) 남기지 않는다
  const onEnter = () => {
    if (videoRef.current) videoRef.current.muted = true; // 영상 호버는 무음(React muted 반영 버그 방어). 오디오는 그대로
    (videoRef.current || audioRef.current)?.play().catch(() => {});
    hookAway();
  };
  const onLeave = () => {
    unhookAway.current?.();
    stopHoverPlay();
    // 셀을 벗어나면 드래그용 원본 data:URL 을 해제해 메모리(풀해상도 base64) 반납 → 썸네일로 복귀.
    // (드래그 페이로드는 dragstart 시점에 이미 확정되므로, 드래그 도중 벗어나 복귀돼도 진행 중 드래그엔 영향 없음)
    if (dragReadyUrl) setDragReadyUrl(null);
  };
  const info = (x: number, y: number) =>
    onInfo({ kind: "file", project, node, meta, x, y });

  // OS·외부 앱으로 끌어낼 원본 파일 선택은 부모가 처리한다.
  // 선택 판단은 부모가 처리. 이미지 표시는 썸네일이지만 네이티브로 내보내는 건 원본이다.
  const onMediaDragStart = (e: React.DragEvent) => {
    e.stopPropagation(); // img → media의 버블링으로 같은 원본 드래그를 두 번 시작하지 않는다.
    // OS·외부 앱 내보내기 + 본창 트레이용 커스텀 타입(application/x-ch-asset)을
    // 부모 exportDrag 가 함께 심는다 — 다중선택이면 선택 전체를 한 번에 싣기 위해(선택 상태를 가진
    // 부모가 처리). 셀은 시작만 위임.
    onExportDrag(node.path, e);
  };

  // ── 이미지 복사(클립보드) ──────────────────────────────────────────────
  // 웹페이지 → 외부 사이트(claude.ai)로는 '파일 드래그'가 브라우저 제약으로 불안정하다.
  // 대신 실제 이미지 바이트를 클립보드에 담아, 대화창에서 Ctrl+V 로 붙여넣게 한다(원본 화질·확실).
  //  · 클릭(사용자 제스처) 안에서 clipboard.write 를 '동기로' 호출하고, 실제 blob 은 Promise 로 넘긴다
  //    → 제스처를 잃지 않으면서 fetch·변환을 비동기로 처리(권장 패턴).
  //  · 클립보드 이미지 쓰기는 image/png 만 안전 → png 아니면 canvas 로 변환.
  const [copyState, setCopyState] = useState<"idle" | "busy" | "ok" | "err">("idle");
  const [copiedCount, setCopiedCount] = useState(0); // 방금 OS 클립보드에 실제로 올라간 파일 수(서버가 알려 준 값)
  const copyTimer = useRef<number | null>(null);
  useEffect(() => () => { if (copyTimer.current != null) clearTimeout(copyTimer.current); }, []);
  // 📋 클릭 후 '드래그로도' 첨부되게 하는 원본 data:URL. img.src 에 심어두면 드래그 시 파일로 실린다.
  //  (로컬서버 URL 을 그대로 드래그하면 외부 사이트 드롭에서 사설망 차단(PNA)으로 첨부가 비어서, 바이트 내장이 필요)
  const [dragReadyUrl, setDragReadyUrl] = useState<string | null>(null);
  // 이 셀이 지금 보이는 파일 — 셀의 key 는 상대경로라, 프로젝트를 바꿨을 때 경로가 같은 다른 파일에 그대로 다시 쓰인다.
  //  원본을 받아 오는 사이(또는 받은 뒤)에 파일이 바뀌면 그 data:URL 은 버린다(조작 규칙 40) — 전엔 새 파일의 이름 아래 앞 파일의 그림이
  //  보이고, 끌면 앞 파일이 실려 나갔다.
  const urlRef = useRef(url);
  urlRef.current = url;
  useEffect(() => setDragReadyUrl(null), [url]);
  const resetCopySoon = () => {
    if (copyTimer.current != null) clearTimeout(copyTimer.current);
    copyTimer.current = window.setTimeout(() => setCopyState("idle"), 1500);
  };
  const copyMedia = () => {
    if (copyState === "busy") return;
    // 앞 복사의 '완료 표시 끄기' 타이머가 남아 있으면 거둔다 — 이 복사가 그 타이머보다 오래 걸리면 아직 복사 중인데 표시가 사라지고 busy 도
    //  풀려 세 번째 요청을 받았다(조작 규칙 52). 끝나면 resetCopySoon 이 새로 건다.
    if (copyTimer.current != null) clearTimeout(copyTimer.current);
    // OS 파일 클립보드를 쓰는 경우: 영상·오디오(브라우저 바이트 복사 불가) 또는 이미지 다중선택(2장 이상).
    //  → 로컬 백엔드가 선택 파일들을 CF_HDROP(파일 목록)으로 올려, 대화창 Ctrl+V 로 한 번에 첨부.
    //  단일 이미지만 아래 브라우저 바이트 복사(+data:URL 드래그)로 간다.
    const useFileClipboard = node.type !== "image" || !!(selectedCount && selectedCount > 1);
    if (useFileClipboard) {
      if (!onCopyFiles) {
        setCopyState("err");
        resetCopySoon();
        return;
      }
      setCopyState("busy");
      onCopyFiles(node.path)
        .then((result) => {
          setCopiedCount(result.copied);
          setCopyState("ok");
          // 고른 수보다 적게 올라갔으면 알린다(조작 규칙 42) — 서버는 한 번에 올리는 수에 상한이 있고(20개) 미디어가 아닌 파일은 건너뛴다.
          //  전엔 그 수를 버리고 '고른 수만큼 복사됨'이라고 했다(21개를 고르면 20개만 올라가고 21개 복사됨).
          if (result.copied < result.asked) {
            flashMsg(t("{asked}개 중 {copied}개만 복사했습니다 — 한 번에 올릴 수 있는 수를 넘었거나, 올릴 수 없는 파일이 섞였습니다.")
              .replace("{asked}", String(result.asked)).replace("{copied}", String(result.copied)));
          }
        })
        .catch((err) => {
          setCopyState("err");
          // 실패 이유를 그대로 노출(서버 미재시작=엔드포인트 없음, 미디어 아님, PowerShell 오류 등 구분).
          void askNotice(`클립보드 복사 실패: ${err?.message || err}`);
        })
        .finally(resetCopySoon);
      return;
    }
    setCopyState("busy");
    setCopiedCount(1); // 한 장이다 — 끝난 표시가 남아 있는 동안 선택이 늘어도 '0개 복사됨'이 되지 않게(Codex 코드 리뷰)
    // 단일 이미지: 브라우저 클립보드(이미지 바이트) + 드래그용 data:URL.
    // 원본 1회 fetch → 두 소비자가 공유(클립보드용 PNG + 드래그용 data:URL). url=원본(같은 오리진이라 차단 없음)
    const blobP = fetch(url).then((r) => {
      if (!r.ok) throw new Error("이미지 로드 실패");
      return r.blob();
    });
    // (1) 드래그용: 원본을 data:URL 로 만들어 img.src 에 심는다 → 이후 이 이미지를 대화창으로 드래그하면 파일로 붙는다.
    blobP
      .then(
        (blob) =>
          new Promise<string>((res, rej) => {
            const fr = new FileReader();
            fr.onload = () => (typeof fr.result === "string" ? res(fr.result) : rej(new Error("read")));
            fr.onerror = () => rej(fr.error);
            fr.readAsDataURL(blob);
          }),
      )
      .then((dataUrl) => {
        if (urlRef.current === url) setDragReadyUrl(dataUrl);
      })
      .catch(() => {
        /* 드래그 준비 실패해도 클립보드(Ctrl+V)는 별개로 동작 */
      });
    // (2) 붙여넣기용: 클립보드에 담는다. 제스처 유지 위해 write 는 동기 호출하고 blob 은 Promise 로 넘긴다.
    //  클립보드 이미지 쓰기는 image/png 만 안전 → png 아니면 canvas 로 변환.
    if (!navigator.clipboard || typeof ClipboardItem === "undefined") {
      // 클립보드 미지원 브라우저 — 드래그 준비만 하고 종료(드래그로는 첨부 가능). 클립보드에는 안 들어갔다 — ✓(Ctrl+V 안내)가 아니라
      //  실패로 알린다: 전엔 ✓ 를 보고 붙이면 예전 클립보드가 붙었다(59회차).
      setCopyState("err");
      resetCopySoon();
      return;
    }
    const pngP = blobP.then(async (blob) => {
      if (blob.type === "image/png") return blob;
      const bmp = await createImageBitmap(blob);
      const canvas = document.createElement("canvas");
      canvas.width = bmp.width;
      canvas.height = bmp.height;
      const ctx = canvas.getContext("2d");
      if (!ctx) throw new Error("canvas 없음");
      ctx.drawImage(bmp, 0, 0);
      bmp.close?.();
      const png = await new Promise<Blob | null>((r) => canvas.toBlob(r, "image/png"));
      if (!png) throw new Error("PNG 변환 실패");
      return png;
    });
    navigator.clipboard
      .write([new ClipboardItem({ "image/png": pngP })])
      .then(() => setCopyState("ok"))
      .catch(() => setCopyState("err"))
      .finally(resetCopySoon);
  };

  // 좌상단 액션 — S(소스)·T(태그)·C(코멘트). 생성파트와 동일 위치/스타일(card-tl/card-sf/card-cm).
  //  · 기능은 어셋 고유: S=소스 등록/해제(meta.is_source), T=태그 인라인 편집(#), C=어셋 코멘트(meta.has_unread). 골드/최종 개념 없음.
  //  · 평소 숨김(호버 시 표시), S 는 소스이면·T 는 태그 있으면·C 는 미확인 코멘트면 항상 표시.
  const topLeft = (
    <div className="card-tl">
      <button
        className={"card-sf" + (meta.is_source ? " on" : "")}
        title={meta.is_source ? `소스: @${meta.source_name || ""} · 클릭=해제` : "소스로 등록 (s)"}
        onMouseDown={(e) => e.stopPropagation()}
        onClick={(e) => {
          e.stopPropagation();
          onS(node.path);
        }}
      >
        S
      </button>
      <button
        className={"card-cm" + (meta.tags.length ? " on" : "")}
        title={
          meta.tags.length
            ? `태그: ${meta.tags.join(", ")} · 클릭=태그 편집 (#)`
            : "태그 입력 (#)"
        }
        onMouseDown={(e) => e.stopPropagation()}
        onClick={(e) => {
          e.stopPropagation();
          onT(node.path);
        }}
      >
        T
      </button>
      <button
        className={"card-cm" + (meta.has_unread ? " alert" : "")}
        title={
          meta.comment_count
            ? `코멘트 ${meta.comment_count}개${meta.has_unread ? " · 미확인" : ""}`
            : "코멘트 (c)"
        }
        onMouseDown={(e) => e.stopPropagation()}
        onClick={(e) => {
          e.stopPropagation();
          onC(node.path);
        }}
      >
        C
      </button>
    </div>
  );

  // 하단 영역: 태그 인라인 편집(키보드 #) 중에는 입력, 그 외엔 컬러바(생성파트와 동일 크기). 색 없으면 없음.
  const statusBar = editingTag ? (
    <div
      className="card-status"
      onClick={(e) => e.stopPropagation()}
      onMouseDown={(e) => e.stopPropagation()}
      onDoubleClick={(e) => e.stopPropagation()}
    >
      <TagEditor
        tags={meta.tags}
        onChange={(next, previous) => onTagsReplace(node.path, next, previous)}
        onBulkAdd={(names) => onBulkTagAdd(node.path, names)}
        onBulkRemove={(names) => onBulkTagRemove(node.path, names)}
        selectedCount={selectedCount}
        onClose={onTagCancel}
        resetSignal={tagResetSignal}
      />
    </div>
  ) : tagEditing && selected ? (
    <div
      className="card-status"
      onClick={(e) => e.stopPropagation()}
      onMouseDown={(e) => e.stopPropagation()}
    >
      <TagEditor
        tags={meta.tags}
        onChange={(next, previous) => onTagsReplace(node.path, next, previous)}
        selectedCount={selectedCount}
        showInput={false}
      />
    </div>
  ) : !isList && meta.color ? (
    <div className="card-colorbar" style={{ background: meta.color }} title="컬러 마커" />
  ) : null;

  // 선택/마퀴/키보드는 그리드 컨테이너에서 위임 처리(data-idx 로 식별).
  return (
    <div
      ref={cellRef}
      className={
        "asset-cell" +
        (isList ? " list" : "") +
        (masonry ? " masonry" : "") +
        (selected ? " selected" : "") +
        (focused ? " focused" : "") +
        (deactivated ? " deactivated" : "")
      }
      style={cellStyle}
      data-idx={idx}
    >
      <div
        className="asset-media"
        style={mediaStyle}
        title={folderLabel ? `${node.name}\n${folderLabel}` : node.name}
        draggable
        onDragStart={onMediaDragStart}
        onMouseEnter={onEnter}
        onMouseLeave={onLeave}
      >
        {isVideo ? (
          <video ref={videoRef} src={url} poster={nearView ? posterSrc : undefined} muted loop playsInline preload="none" draggable={false} style={fillStyle} />
        ) : isAudio ? (
          <div className="audio-tile" style={fillStyle}>
            <span className="audio-glyph">🎵</span>
            <audio ref={audioRef} src={url} loop preload="none" />
          </div>
        ) : (
          <img
            src={dragReadyUrl || imgSrc}
            loading="lazy"
            decoding="async"
            // ★img 자체를 드래그 소스로 — 이래야 크롬이 '이미지 드래그'로 인식해 외부 웹앱(클로드 대화창)에
            //  이미지를 네이티브로 실어준다(div 드래그는 인식 안 됨). onDragStart 는 감싼 div 와 같은 핸들러라
            //  내부 캔버스·트레이용 커스텀 타입·원본 File 도 그대로 함께 실린다.
            draggable
            onDragStart={onMediaDragStart}
            alt={node.name}
            style={fillStyle}
          />
        )}
        {isVideo && <span className="play-badge">▶</span>}
        {isAudio && <span className="play-badge">♪</span>}
        {lastViewed && <LastViewedBadge />}
        {topLeft}
        {folderLabel && <div className="card-bottom">
          <span className="card-folder static"><span>{folderLabel}</span></span>
        </div>}

        <div
          className="thumb-overlay"
          onClick={(e) => e.stopPropagation()}
          onDoubleClick={(e) => e.stopPropagation()}
        >
          <div className="ov-top">
            <button className="ov-icon ov-info" title="정보" onClick={(e) => info(e.clientX, e.clientY)}>
              <InfoIcon />
            </button>
          </div>
          <div className="ov-bottom">
            {!isList && <span className="ov-name">{node.name}</span>}
            <button
              className={"ov-icon" + (copyState === "ok" ? " ok" : copyState === "err" ? " err" : "")}
              title={
                selectedCount && selectedCount > 1
                  ? copyState === "ok"
                    ? `${copiedCount}개 복사됨! 대화창에서 Ctrl+V`
                    : copyState === "err"
                      ? "복사 실패"
                      : `선택한 ${selectedCount}개 복사 → 대화창에서 Ctrl+V`
                  : node.type === "image"
                    ? copyState === "ok"
                      ? "준비됨! 이미지를 대화창으로 드래그하거나 Ctrl+V"
                      : copyState === "err"
                        ? "복사 실패 (브라우저 미지원 가능)"
                        : "이미지 준비 → 대화창으로 드래그하거나 Ctrl+V"
                    : copyState === "ok"
                      ? "복사됨! 대화창에서 Ctrl+V"
                      : copyState === "err"
                        ? "복사 실패"
                        : "파일 복사 → 대화창에서 Ctrl+V (대상이 이 형식을 받아야 함)"
              }
              onClick={(e) => {
                e.stopPropagation();
                copyMedia();
              }}
            >
              {copyState === "busy" ? "…" : copyState === "ok" ? "✓" : copyState === "err" ? "⚠" : "📋"}
            </button>
            <button
              className="ov-icon"
              title={t("원본 위치 열기 (탐색기)")}
              onClick={(e) => {
                e.stopPropagation();
                api
                  .revealAsset(project, node.path)
                  .catch(reportSourceLocationError);
              }}
            >
              📂
            </button>
            <button className="ov-icon" title="다운로드" onClick={() => downloadOne(url, node.name)}>
              ⤓
            </button>
          </div>
        </div>
      </div>

      {isList && meta.color && (
        <div className="list-color-bar" style={{ background: meta.color }} />
      )}
      {isList ? (
        <div className="card-detail">
          <div className="cd-model">
            <span className="cd-type-ic">{isVideo ? "🎬" : isAudio ? "🎵" : "🖼"}</span>
            {node.name}
          </div>
          <button
            className="info-path-btn cd-path"
            title={t("원본 위치 열기 (탐색기)")}
            onClick={(e) => {
              e.stopPropagation();
              api.revealAsset(project, node.path).catch(reportSourceLocationError);
            }}
          >
            <span className="info-path">{node.path}</span>
            <span className="info-path-icon">↗</span>
          </button>
          <div className="cd-meta">
            <span className="cd-chip">{isVideo ? "영상" : isAudio ? "오디오" : "이미지"}</span>
            {meta.tags.length > 0 && <span className="cd-chip"># {meta.tags.join(", ")}</span>}
            {meta.is_source && <span className="cd-chip">@{meta.source_name || "소스"}</span>}
          </div>
          {statusBar}
        </div>
      ) : (
        statusBar
      )}
    </div>
  );
});

// 다운로드: 로컬 서빙 URL 은 download 속성, 외부 URL 은 새 탭.
