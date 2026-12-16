import type { Ctx2D } from "../boardCanvasDraw";
import { memoMeasureSig, memoTextStyle, normalizeMemoCard } from "../sceneMemo";
import { defineBoardKind } from "./define";

/** 숨은 MemoCard에서 읽은 글 조각의 자리. y는 글꼴 기준선이다. */
export interface MemoTextRun { text: string; x: number; y: number }
export interface MemoLayout { runs: MemoTextRun[]; authorY?: number }

type TextSegmenter = { segment(text: string): Iterable<{ segment: string }> };
const Segmenter = (Intl as unknown as { Segmenter?: new (locale: undefined, options: { granularity: "grapheme" }) => TextSegmenter }).Segmenter;
const lettersOf = (text: string) => Segmenter ? Array.from(new Segmenter(undefined, { granularity: "grapheme" }).segment(text), part => part.segment) : Array.from(text);

// shortcut: 첫 DOM 측정이 오기 전만 폭으로 줄을 나눈다. 준비 단계 측정 계약이 생기면 이 임시 그리기를 없앤다.
function pendingLines(g: Ctx2D, text: string, width: number): string[] {
  const lines: string[] = [];
  for (const paragraph of text.split(/\r\n|\r|\n/)) {
    let line = "";
    for (const word of paragraph.match(/\s+|\S+/gu) ?? []) {
      if (line && g.measureText(line + word).width > width) { lines.push(line); line = ""; }
      for (const ch of word) {
        if (line && g.measureText(line + ch).width > width) { lines.push(line); line = ""; }
        line += ch;
      }
    }
    lines.push(line);
  }
  return lines;
}

export const memo = defineBoardKind({
  kind: "memo",
  build(card, _box, ctx) {
    const safe = normalizeMemoCard(card), style = memoTextStyle(safe), measured = ctx.measurement?.(card);
    return { text: safe.text!, bg: safe.bg!, color: safe.color || "#131416", font: `${style.fontWeight} ${style.fontSize}px ${style.fontFamily}`,
      size: style.fontSize!, align: style.textAlign!, author: safe.hideAuthor ? null : safe.author || "사용자", locked: safe.locked,
      measured: measured && { w: measured.w, h: measured.h }, layout: measured?.extra?.memo as MemoLayout | undefined };
  },
  draw(g, data, box) {
    g.save();
    g.translate(box.x, box.y);
    g.beginPath(); g.roundRect(0, 0, box.w, box.h, 4);
    g.fillStyle = data.bg; g.fill();
    g.clip();
    g.fillStyle = data.color; g.font = data.font; g.textAlign = "left"; g.textBaseline = "alphabetic";
    if (data.layout) {
      for (const run of data.layout.runs) g.fillText(run.text, run.x, run.y);
    } else {
      g.textAlign = data.align === "justify" ? "left" : data.align;
      const x = data.align === "center" ? box.w / 2 : data.align === "right" ? box.w - 11 : 11;
      const metrics = g.measureText("Mg"), ascent = metrics.fontBoundingBoxAscent ?? data.size;
      const descent = metrics.fontBoundingBoxDescent ?? 0;
      pendingLines(g, data.text, box.w - 22).forEach((line, i) => {
        const y = 10 + (i + 0.5) * data.size * 1.4 + (ascent - descent) / 2;
        g.fillText(line, x, y);
      });
    }
    if (data.author !== null) {
      g.save();
      g.beginPath(); g.rect(11, box.h - 20, box.w - 35, 12); g.clip();
      g.font = "400 10px sans-serif"; g.textAlign = "left"; g.globalAlpha = 0.5;
      let author = data.author;
      if (g.measureText(author).width > box.w - 35) {
        const letters = lettersOf(author);
        while (letters.length && g.measureText(letters.join("") + "…").width > box.w - 35) letters.pop();
        author = letters.join("") + "…";
      }
      g.fillText(author, 11, data.layout?.authorY ?? box.h - 10);
      g.restore();
    }
    if (data.locked) {
      // ViewIcons.LockIcon: 24칸 그림을 16px로, 위·오른쪽 여백 6px.
      g.save(); g.translate(box.w - 22, 6); g.scale(16 / 24, 16 / 24);
      g.globalAlpha = 0.6; g.strokeStyle = data.color; g.lineWidth = 2; g.lineCap = "round"; g.lineJoin = "round";
      g.beginPath(); g.roundRect(5, 10, 14, 11, 2); g.stroke();
      g.beginPath(); g.moveTo(8, 10); g.lineTo(8, 7); g.arc(12, 7, 4, Math.PI, 0); g.lineTo(16, 10); g.stroke();
      g.beginPath(); g.moveTo(12, 14); g.lineTo(12, 17); g.stroke(); g.restore();
    }
    g.restore();
  },
  sources: () => [],
  appearance: data => data,
  rules: data => ({ border: "none", radius: 4, ports: [], label: null, hitShape: { kind: "rect" },
    bleed: { top: 18, right: 18, bottom: 22, left: 18, appearance: data.bg,
      draw(g, box, selected) {
        const scale = g.getTransform?.()?.a ?? 1;
        g.save(); g.fillStyle = data.bg; g.shadowColor = "rgba(0,0,0,.22)"; g.shadowOffsetY = 4 * scale; g.shadowBlur = 12 * scale;
        g.beginPath(); g.roundRect(box.x, box.y, box.w, box.h, 4); g.fill();
        g.shadowColor = "transparent";
        if (selected) { g.strokeStyle = "#c4e84a"; g.lineWidth = 2; g.beginPath(); g.roundRect(box.x - 1, box.y - 1, box.w + 2, box.h + 2, 5); g.stroke(); }
        g.restore();
      } },
  }),
  measurement: card => memoMeasureSig(card),
});
