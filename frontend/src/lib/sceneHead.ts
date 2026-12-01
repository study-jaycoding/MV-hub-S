import type { SceneCard } from "./scenes";

export type HeadStyle = Pick<SceneCard, "fontSize" | "color" | "bg" | "fontFamily" | "align" | "bold" | "italic" | "underline" | "strike" | "locked">;
/** 배경 판 색 = 고른 색 24%(어두운 캔버스에서 글씨가 읽히게 — 힉스필드 그림 4). #rrggbb 가 아니면 배경 없음. */
export function headBackground(bg: string | undefined): string | undefined {
  if (!bg || !/^#[0-9a-f]{6}$/i.test(bg)) return undefined;
  const n = parseInt(bg.slice(1), 16);
  return `rgba(${n >> 16}, ${(n >> 8) & 255}, ${n & 255}, 0.24)`;
}
export const HEAD_FONTS = {
  sans: '"Inter", "Segoe UI", system-ui, -apple-system, sans-serif',
  serif: '"Batang", "Noto Serif KR", Georgia, serif',
  mono: 'Consolas, "D2Coding", monospace',
  hand: '"Segoe Print", "Comic Sans MS", cursive',
};

/** 편집·읽기·GPU가 같은 저장 값을 같은 글씨로 해석한다. */
export function headTextStyle(card: HeadStyle) {
  const background = headBackground(card.bg);
  return {
    fontSize: card.fontSize ?? 32, color: card.color || "#e8c341",
    fontFamily: HEAD_FONTS[card.fontFamily ?? "sans"], textAlign: card.align ?? "left",
    fontWeight: card.bold === false ? 500 : 900, fontStyle: card.italic ? "italic" : "normal",
    textDecorationLine: [card.underline && "underline", card.strike && "line-through"].filter(Boolean).join(" ") || "none",
    // 배경이 있으면 판 + 넉넉한 여백·둥근 모서리, 글씨 그림자 없음(없으면 CSS 의 2px 6px·그림자 그대로)
    ...(background ? { background, padding: "0.45em 0.7em", borderRadius: 8, textShadow: "none" } : null),
  };
}

export const isLockedNote = (card: SceneCard) => (card.kind === "memo" || card.kind === "table" || card.kind === "stroke") ? card.locked === true : card.kind === "head" && !!card.locked;
