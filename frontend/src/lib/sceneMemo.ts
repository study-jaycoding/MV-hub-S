import type { SceneCard } from "./scenes";
import { HEAD_FONTS } from "./sceneHead";

export const MEMO_SIZE = 176;
export const MEMO_MIN_SIZE = { w: 88, h: 44 };
export const MEMO_COLORS = ["#e2e8f0", "#86efac", "#fde68a", "#fca5a5", "#99f6e4", "#93c5fd", "#f9a8d4", "#9ca3af"];
export type MemoStyle = Pick<SceneCard, "bg" | "color" | "fontSize" | "fontFamily" | "align" | "bold" | "hideAuthor" | "locked">;

// TS lib에 없는 모양만 적어 이모지를 자르지 않고, 없는 환경은 코드포인트로 센다.
type AuthorSegmenter = { segment(text: string): Iterable<{ segment: string }> };
const Segmenter = typeof Intl !== "undefined" ? (Intl as unknown as { Segmenter?: new (locale: undefined, options: { granularity: "grapheme" }) => AuthorSegmenter }).Segmenter : undefined;
const AUTHOR_SEGMENTS = Segmenter ? new Segmenter(undefined, { granularity: "grapheme" }) : null;

export function cleanMemoAuthor(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const name = value.normalize("NFC").replace(/[\r\n\t\u2028\u2029]/g, " ").replace(/[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, "").trim();
  const letters = AUTHOR_SEGMENTS ? AUTHOR_SEGMENTS.segment(name) : name;
  let author = "", count = 0, codePoints = 0;
  for (const part of letters) {
    if (count++ === 120) break;
    const letter = typeof part === "string" ? part : part.segment;
    const size = Array.from(letter).length;
    if (codePoints + size > 480) break;
    codePoints += size;
    author += letter;
  }
  return author.trim() || undefined;
}
const hex = (value: unknown): value is string => typeof value === "string" && /^#[0-9a-f]{6}$/i.test(value);
const finite = (value: unknown, fallback: number, min: number, max = Number.MAX_SAFE_INTEGER) => typeof value === "number" && Number.isFinite(value) ? Math.max(min, Math.min(max, Math.round(value))) : fallback;
export const memoBackground = (value: unknown) => typeof value === "string" && MEMO_COLORS.includes(value.toLowerCase()) ? value.toLowerCase() : MEMO_COLORS[0];

// 공책·창 인계는 원문을 보존하므로 표시할 때도 새 필드의 모양을 확인한다.
export function normalizeMemoCard(card: SceneCard): SceneCard {
  const { italic: _italic, underline: _underline, strike: _strike, ...copy } = card;
  return { ...copy, text: typeof card.text === "string" ? card.text : "", w: finite(card.w, MEMO_SIZE, 88), h: finite(card.h, MEMO_SIZE, 44),
    bg: memoBackground(card.bg), color: hex(card.color) ? card.color : undefined, fontSize: finite(card.fontSize, 16, 12, 200),
    fontFamily: typeof card.fontFamily === "string" && Object.prototype.hasOwnProperty.call(HEAD_FONTS, card.fontFamily) ? card.fontFamily : "sans",
    align: ["left", "center", "right", "justify"].includes(card.align ?? "") ? card.align : "left",
    bold: card.bold === true, locked: card.locked === true, author: cleanMemoAuthor(card.author), hideAuthor: card.hideAuthor === true };
}
export function memoTextStyle(card: SceneCard) {
  const safe = normalizeMemoCard(card);
  return { fontSize: safe.fontSize, fontFamily: HEAD_FONTS[safe.fontFamily!], fontWeight: safe.bold ? 700 : 400, textAlign: safe.align };
}
export function memoMeasureSig(card: SceneCard): string {
  const c = normalizeMemoCard(card);
  return JSON.stringify([c.text, c.w, c.h, c.fontSize, c.fontFamily, c.align, c.bold, c.author, c.hideAuthor]);
}
export function cleanMemoStyle(style: MemoStyle): MemoStyle | null {
  const out: MemoStyle = {};
  for (const key of Object.keys(style)) {
    const value = style[key as keyof MemoStyle];
    switch (key) {
      case "bg": if (typeof value !== "string" || !MEMO_COLORS.includes(value.toLowerCase())) return null; out.bg = value.toLowerCase(); break;
      case "color": if (value !== undefined && !hex(value)) return null; out.color = value; break;
      case "fontSize": if (typeof value !== "number" || !Number.isFinite(value)) return null; out.fontSize = finite(value, 16, 12, 200); break;
      case "fontFamily": if (typeof value !== "string" || !Object.prototype.hasOwnProperty.call(HEAD_FONTS, value)) return null; out.fontFamily = value as SceneCard["fontFamily"]; break;
      case "align": if (!["left", "center", "right", "justify"].includes(String(value))) return null; out.align = value as SceneCard["align"]; break;
      case "bold": case "hideAuthor": case "locked": if (typeof value !== "boolean") return null; out[key] = value; break;
      default: return null;
    }
  }
  return out;
}
