import type { Ctx2D } from "../boardCanvasDraw";
import { defineBoardKind } from "./define";
import { inputCountParts } from "../sceneMedia";

const FONT = '"Inter", "Segoe UI", system-ui, -apple-system, sans-serif';

// ViewCard·ViewSequencePreview·scene.css의 정지 모습. 재생 주소는 이미지 디코더에 넘기지 않는다.
export const view = defineBoardKind({
  kind: "view",
  build(card, _box, ctx) {
    if (!ctx.kinds) return null;
    const { clips, texts, inputTexts } = ctx.kinds.view(card);
    return { count: clips.length, poster: clips[0]?.thumb || null, text: clips.length ? "" : texts.join("\n\n"), hasText: !clips.length && texts.length > 0,
      inputCounts: inputCountParts([...clips.map(clip => clip.type), ...inputTexts.map(() => "text" as const)]) };
  },
  sources: data => data.count && data.poster ? [data.poster] : [],
  appearance: data => data,
  rules: data => ({ color: "#61eaff", radius: 12, transparentBody: false, border: "default", ports: [{ side: "in" }], label: "View", hitShape: { kind: "rect" }, inputCounts: data.inputCounts }),
  draw(g, data, box, imageOf) {
    const { x, y, w, h } = box;
    const hasButton = data.count > 0 || data.hasText;
    // 바깥 테두리 2px + 본문 여백 8px. 단추는 14px 글줄 + 위아래 5px.
    const bx = x + 10, by = y + 10, bw = Math.max(0, w - 20), bh = Math.max(0, h - 20 - (hasButton ? 32 : 0));
    g.save();
    g.beginPath(); g.roundRect(x, y, w, h, 12); g.clip();
    g.fillStyle = "#0c0d11"; g.fillRect(x, y, w, h);
    if (data.count) {
      g.save();
      g.beginPath(); g.roundRect(bx, by, bw, bh, 8); g.clip();
      g.fillStyle = "#05060a"; g.fillRect(bx, by, bw, bh);
      const image = data.poster ? imageOf(data.poster) : null;
      if (image) {
        const iw = (image as HTMLImageElement).naturalWidth || (image as { width?: number }).width || bw;
        const ih = (image as HTMLImageElement).naturalHeight || (image as { height?: number }).height || bh;
        const scale = Math.min(bw / iw, bh / ih);
        g.drawImage(image, bx + (bw - iw * scale) / 2, by + (bh - ih * scale) / 2, iw * scale, ih * scale);
      } else if (!data.poster) {
        g.fillStyle = "#15171d"; g.fillRect(bx, by, bw, bh);
        g.strokeStyle = "#0f1116"; g.lineWidth = 6;
        g.beginPath();
        for (let d = -bh; d < bw + bh; d += 12 * Math.SQRT2) {
          g.moveTo(bx + d, by + bh); g.lineTo(bx + d + bh, by);
        }
        g.stroke();
      }
      if (data.count > 1) {
        g.font = `700 10px ${FONT}`;
        const label = `${data.count}개 이어보기`;
        const width = Math.min(bw - 12, g.measureText(label).width + 18);
        const lines = wrap(g, label, Math.max(1, width - 18), true);
        const height = lines.length * 12 + 4, top = by + bh - 8 - height;
        g.fillStyle = "rgba(0,0,0,0.6)";
        g.beginPath(); g.roundRect(bx + (bw - width) / 2, top, Math.max(0, width), height, 8); g.fill();
        g.fillStyle = "#fff"; g.textAlign = "center"; g.textBaseline = "middle";
        lines.forEach((line, i) => g.fillText(line, bx + bw / 2, top + 8 + i * 12));
      }
      g.restore();
    } else if (data.hasText) {
      g.save(); g.beginPath(); g.rect(bx, by, bw, bh); g.clip();
      g.font = `400 11px ${FONT}`; g.fillStyle = "#cdd3dc"; g.textAlign = "left"; g.textBaseline = "middle";
      const lines = wrap(g, data.text, bw);
      for (let i = 0; i * 16.5 < bh && i < lines.length; i++) g.fillText(lines[i], bx, by + 8.25 + i * 16.5);
      g.restore();
    } else {
      g.font = `400 11px ${FONT}`; g.fillStyle = "#8b909c"; g.textAlign = "center"; g.textBaseline = "middle";
      g.fillText("생성물/텍스트 연결", x + w / 2, y + h / 2);
    }
    if (hasButton) {
      g.fillStyle = "rgba(97,234,255,0.16)";
      g.beginPath(); g.roundRect(bx, y + h - 34, bw, 24, 7); g.fill();
      g.font = `700 12px ${FONT}`; g.fillStyle = "#61eaff"; g.textAlign = "center"; g.textBaseline = "middle";
      g.fillText(data.count ? "▶ 재생" : "📄 텍스트 보기", x + w / 2, y + h - 22);
    }
    g.restore();
  },
});

// shortcut: Canvas2D의 글자 폭으로 줄을 나눔, 브라우저별 한글·혼합 문장 줄 경계가 다르면 DOM 줄 측정으로 교체.
function wrap(g: Ctx2D, text: string, width: number, keepAll = false): string[] {
  const lines: string[] = [];
  for (const paragraph of text.replace(/\r\n?/g, "\n").split("\n")) {
    let line = "";
    const tokens = paragraph.match(keepAll ? /\S+\s*|\s+/gu : /[\p{Script=Han}\p{Script=Hangul}\p{Script=Hiragana}\p{Script=Katakana}]|[^\s\p{Script=Han}\p{Script=Hangul}\p{Script=Hiragana}\p{Script=Katakana}]+|\s+/gu) || [];
    for (const token of tokens) {
      if (line && g.measureText(line + token).width > width) { lines.push(line); line = ""; }
      if (!keepAll && g.measureText(token).width > width) {
        for (const char of token) {
          if (line && g.measureText(line + char).width > width) { lines.push(line); line = ""; }
          line += char;
        }
      } else line += token;
    }
    lines.push(line);
  }
  return lines;
}
