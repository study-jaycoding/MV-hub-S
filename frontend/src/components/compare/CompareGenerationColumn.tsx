// 버전 비교 서랍(CompareInfoDrawer)의 칸 조각 — 프롬프트 칠하기·참고 그림 단추. 예전 한 열(그림·모델·값) 컴포넌트에서 남은 부분이다(Jay 12-11 B안).
import {
  ELEMENT_RE,
  ELEMENT_SPLIT_RE,
  refKey,
  tokenizePrompt,
} from "../../lib/compareDiff";
import { displayThumb, hideBrokenImg, showLoadedImg, thumbUrl } from "../../lib/media";
import { refSrc } from "../../lib/promptParts";
import type { Reference } from "../../types";
import type { CompareSourcePreview } from "./CompareSourceLightbox";
import { MediaThumbnail } from "../MediaThumbnail";

/** 모든 버전에 공통이 아닌 <<<엘리먼트>>> 는 녹색, 단어는 노랑. */
export function renderPrompt(text: string, common: Set<string>, commonElems: Set<string>) {
  const parts = text.split(ELEMENT_SPLIT_RE);
  return parts.map((part, partIndex) => {
    if (!part) return null;
    if (ELEMENT_RE.test(part)) {
      const changed = !commonElems.has(part.toLowerCase());
      return (
        <span key={partIndex} className={changed ? "cmp-diff-g" : undefined}>
          {part}{" "}
        </span>
      );
    }
    return tokenizePrompt(part).map((token, tokenIndex) => {
      const diff = !common.has(token.toLowerCase());
      return (
        <span key={partIndex + "-" + tokenIndex} className={diff ? "cmp-diff" : undefined}>
          {token}{" "}
        </span>
      );
    });
  });
}

function refThumb(reference: Reference) {
  return thumbUrl(reference.thumbnail_path || reference.file_path, 128);
}

/** 한 버전의 참고 그림 — 모든 버전에 공통이 아닌 것은 노란 테두리, 누르면 원본 보기. */
export function CompareRefButtons({
  references,
  commonRefs,
  onSourcePreview,
}: {
  references: Reference[];
  commonRefs: Set<string>;
  onSourcePreview: (preview: CompareSourcePreview) => void;
}) {
  return (
    <div className="cmp-refs">
      {references.map((reference) => {
        const isDiff = !commonRefs.has(refKey(reference));
        // InfoPopup 과 동일하게 displayThumb — asset: 토큰/영상 경로를 백엔드 첫 프레임 포스터로 변환한다.
        //  (thumbUrl 은 asset: 를 안 바꿔 poster 가 null→검정이 됐다.)
        const poster = displayThumb(reference.thumbnail_path || reference.file_path, 128);
        const full =
          refSrc(reference.file_path) || reference.source_url || refThumb(reference) || "";
        return (
          <button
            key={reference.id}
            type="button"
            className={"cmp-ref-btn" + (isDiff ? " diff" : "")}
            title={
              (isDiff ? "다른 소스 — " : "") +
              (reference.role || "참조") +
              " · 클릭하면 원본 보기"
            }
            onClick={() =>
              onSourcePreview({
                url: full,
                type: reference.type,
                name: reference.role || "소스",
              })
            }
          >
            {reference.type === "video" ? (
              <MediaThumbnail
                className="cmp-ref"
                thumb={poster}
                isVideo
                src={refSrc(reference.file_path) || undefined}
                fallback={<span className="cmp-ref cmp-ref-ph">🎞</span>}
              />
            ) : reference.type === "audio" ? (
              <span className="cmp-ref cmp-ref-ph">🎵</span>
            ) : (
              <img
                src={poster || undefined}
                className="cmp-ref"
                alt={reference.role || "reference"}
                onError={hideBrokenImg}
                onLoad={showLoadedImg}
              />
            )}
          </button>
        );
      })}
    </div>
  );
}
