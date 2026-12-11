import { MemoContent } from "../../../shared/ui/MemoContent";
import { memoTextStyle, normalizeMemoCard } from "../../../lib/sceneMemo";
import type { MemoLayout, MemoTextRun } from "../../../lib/boardDraw/memo";
import type { GpuMeasureModule } from "./gpuMeasureRegistry";

/** 줄바꿈·양쪽 정렬·탭 위치는 Canvas의 추측 대신 실제 읽기 본문에서 얻는다. */
function readMemo(element: HTMLDivElement): MemoLayout | undefined {
  const body = element.querySelector<HTMLElement>(".scene-memonode-text")!;
  const node = body.firstChild!;
  const origin = element.getBoundingClientRect(), range = document.createRange();
  // jsdom처럼 배치가 없는 환경에서는 첫 그리기를 유지한다.
  if (!range.getBoundingClientRect) return undefined;
  const baseline = (el: HTMLElement) => {
    const marker = document.createElement("span");
    marker.style.cssText = "display:inline-block;width:0;height:0;padding:0;border:0;vertical-align:baseline";
    el.append(marker);
    const y = marker.getBoundingClientRect().top - origin.top;
    marker.remove();
    return y;
  };
  const text = node.textContent!, runs: MemoTextRun[] = [];
  range.setStart(node, text.length - 1); range.setEnd(node, text.length);
  const baselineOffset = baseline(body) - (range.getBoundingClientRect().top - origin.top);
  const justified = getComputedStyle(body).textAlign === "justify";
  let offset = 0, previousRight = 0;
  for (const letter of text) {
    range.setStart(node, offset); range.setEnd(node, offset + letter.length);
    const rect = range.getBoundingClientRect();
    offset += letter.length;
    if (/[\r\n\t\u200b]/u.test(letter) || (justified && /\s/u.test(letter))) { previousRight = NaN; continue; }
    const x = rect.left - origin.left, y = rect.top - origin.top + baselineOffset;
    const last = runs[runs.length - 1];
    const spacedLetter = justified && /[\p{Script=Han}\p{Script=Hangul}\p{Script=Hiragana}\p{Script=Katakana}]/u.test(letter);
    if (last && last.y === y && Number.isFinite(previousRight) && (!justified || (!spacedLetter && Math.abs(x - previousRight) < 0.1))) {
      last.text += letter;
      last.x = Math.min(last.x, x);
    }
    else runs.push({ text: letter, x, y });
    previousRight = spacedLetter ? NaN : rect.right - origin.left;
  }
  const author = element.querySelector<HTMLElement>(".scene-memonode-author");
  return { runs, ...(author ? { authorY: baseline(author) } : {}) };
}

export const memoMeasure: GpuMeasureModule = {
  kind: "memo",
  create(card, ctx) {
    const safe = normalizeMemoCard(card);
    return { className: "scene-card-memo", width: ctx.widthOf(card), style: { minHeight: safe.h },
      node: <div className="scene-memonode" style={{ background: safe.bg, ...memoTextStyle(safe) }}>
        <MemoContent text={safe.text!} author={safe.author} hideAuthor={safe.hideAuthor} />
      </div>,
      readExtra: element => ({ memo: readMemo(element) }) };
  },
};
