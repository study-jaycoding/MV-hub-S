// v02 DAM — 버전 비교 + 차이 하이라이트 (로드맵 PART 3 §3-2-2).
// 벌크 선택한 2개+ 생성본을 나란히 놓고 프롬프트 단어·파라미터 값의 '의미 있는' 차이를 색칠한다.
// 계보 무관 — 아무거나 골라 비교(로드맵 결정사항). 데이터는 이미 클라이언트에 있어 서버 호출 없음.
// 틀은 미디어 비교 창(VideoCompareModal) 그대로 — 겹쳐 비교·바뀐 픽셀·순서 바꾸기·재생 줄·전체화면. 버전에만 있는 것은
//  아래 접는 '생성 정보' 서랍(CompareInfoDrawer)과 창 끌기·크기 조절이다(Jay 12-11 B안).
import { useEffect, useRef, useState } from "react";
import { useModelDisplayName } from "../lib/modelCatalog";
import { thumbOf } from "../lib/media";
import { addWindowPointerDrag, removeWindowPointerDrag } from "../lib/windowDrag";
import {
  fitCompareWindowToViewport,
  moveCompareWindow,
  resizeCompareWindow,
  type CompareWindowRect,
} from "../lib/compareWindow";
import { CompareInfoDrawer } from "./compare/CompareInfoDrawer";
import {
  CompareSourceLightbox,
  type CompareSourcePreview,
} from "./compare/CompareSourceLightbox";
import { VideoCompareModal, type CompareVideo } from "./VideoCompareModal";
import type { Generation } from "../types";

// 서랍 펼침 — 처음엔 펼치고, 그 뒤로는 마지막 상태를 기억한다(시안 추천값).
const OPEN_KEY = "cmpInfoOpen";

/** 생성본 → 틀이 그릴 미디어. 그림은 원본(실패하면 썸네일), 크게 보기도 원본. */
function toCompareMedia(g: Generation, modelName: (model: string | null, params?: Record<string, unknown> | null) => string): CompareVideo {
  const a = g.assets?.[0];
  const thumb = thumbOf(g, 512) || undefined;
  return {
    url: a?.file_path || thumb || "",
    name: modelName(g.model, g.params) || g.prompt?.slice(0, 40) || "생성",
    type: a?.type === "video" ? "video" : "image",
    fallback: thumb,
    full: a?.file_path || undefined,
    final: !!g.is_final,
  };
}

export function CompareModal({
  gens,
  onClose,
}: {
  gens: Generation[];
  onClose: () => void;
}) {
  const modelName = useModelDisplayName();
  const [onlyDiff, setOnlyDiff] = useState(false); // [다른 것만] — 같은 줄·값은 접는다
  const [big, setBig] = useState(false); // [글만 크게] — 그림 띠를 접고 서랍이 창을 채운다(옛 프롬프트 비교)
  const [open, setOpen] = useState<boolean>(() => {
    try {
      return localStorage.getItem(OPEN_KEY) !== "0";
    } catch {
      return true; // 스토리지 차단 환경 — 처음 상태(펼침)
    }
  });
  useEffect(() => {
    try {
      localStorage.setItem(OPEN_KEY, open ? "1" : "0");
    } catch {
      /* 스토리지 차단 환경 — 유지 저장만 건너뛴다 */
    }
  }, [open]);
  // 참고 그림 원본 — 비교 창 위에 뜨는 자체 라이트박스(전역 미리보기는 z-index 가 낮아 가림).
  const [srcPreview, setSrcPreview] = useState<CompareSourcePreview | null>(null);
  const openSource = (preview: CompareSourcePreview) => {
    if (document.fullscreenElement) void document.exitFullscreen?.()?.catch(() => {}); // 라이트박스는 창 밖 형제라 전체화면 위에 안 보인다
    setSrcPreview(preview);
  };

  // 창 끌어 옮기기·모서리 크기 조절 — 버전 비교에만 있던 것(시안 추천: 남김).
  const [windowRect, setWindowRect] = useState<CompareWindowRect | null>(null);
  const interactionCleanupRef = useRef<(() => void) | null>(null);
  useEffect(() => {
    const onViewportResize = () => {
      setWindowRect((current) =>
        current
          ? fitCompareWindowToViewport(current, window.innerWidth, window.innerHeight)
          : null,
      );
    };
    window.addEventListener("resize", onViewportResize);
    return () => {
      window.removeEventListener("resize", onViewportResize);
      interactionCleanupRef.current?.();
    };
  }, []);

  const beginWindowInteraction = (
    mode: "move" | "resize",
    event: React.PointerEvent<HTMLElement>,
  ) => {
    if (event.button !== 0 || document.fullscreenElement) return;
    if (mode === "move" && (event.target as HTMLElement).closest("button, input, label")) return;
    const box = event.currentTarget.closest(".cmp-modal")?.getBoundingClientRect();
    if (!box) return;
    const start: CompareWindowRect = { left: box.left, top: box.top, width: box.width, height: box.height };
    event.preventDefault();
    interactionCleanupRef.current?.();
    setWindowRect(start);
    const pointerId = event.pointerId;
    const startX = event.clientX;
    const startY = event.clientY;

    const onPointerMove = (nextEvent: PointerEvent) => {
      if (nextEvent.pointerId !== pointerId) return;
      const deltaX = nextEvent.clientX - startX;
      const deltaY = nextEvent.clientY - startY;
      setWindowRect(
        mode === "move"
          ? moveCompareWindow(start, deltaX, deltaY, window.innerWidth, window.innerHeight)
          : resizeCompareWindow(start, deltaX, deltaY, window.innerWidth, window.innerHeight),
      );
    };
    // 끝 — 놓은 것(pointerup)·취소, 그리고 놓친 것(창을 떠남·단추를 뗀 채 온 움직임 — lib/windowDrag). 다른 포인터의 up·cancel 은 무시한다.
    const stop = (nextEvent: Event) => {
      if ("pointerId" in nextEvent && nextEvent.pointerId !== pointerId) return;
      cleanup();
    };
    const cleanup = () => {
      removeWindowPointerDrag(onPointerMove, stop);
      interactionCleanupRef.current = null;
    };
    interactionCleanupRef.current = cleanup;
    addWindowPointerDrag(onPointerMove, stop);
  };

  return (
    <>
      <VideoCompareModal
        videos={gens.map((g) => toCompareMedia(g, modelName))}
        onClose={() => (srcPreview ? setSrcPreview(null) : onClose())}
        extras={{
          label: "버전 비교",
          kind: "버전",
          hints: ["녹색 = 바뀐 <<<엘리먼트>>>", "노랑 = 바뀐 단어·값"],
          hideMedia: big,
          drawer: (order) => (
            <CompareInfoDrawer
              gens={gens}
              order={order}
              modelName={modelName}
              open={open}
              onOpen={setOpen}
              onlyDiff={onlyDiff}
              onOnlyDiff={setOnlyDiff}
              big={big}
              onBig={setBig}
              onSourcePreview={openSource}
            />
          ),
          frameClass: "cmp-window",
          frameStyle: windowRect
            ? { left: windowRect.left, top: windowRect.top, width: windowRect.width, height: windowRect.height, transform: "none" }
            : undefined,
          onHeadPointerDown: (event) => beginWindowInteraction("move", event),
          frameExtra: (
            <div
              className="cmp-window-resize"
              onPointerDown={(event) => beginWindowInteraction("resize", event)}
              title="드래그하여 창 크기 조절"
              aria-hidden="true"
            />
          ),
        }}
      />
      <CompareSourceLightbox preview={srcPreview} onClose={() => setSrcPreview(null)} />
    </>
  );
}
