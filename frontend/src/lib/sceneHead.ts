import type { SceneCard } from "./scenes";

export type HeadStyle = Pick<SceneCard, "fontSize" | "color" | "fontFamily" | "align" | "bold" | "italic" | "underline" | "strike" | "locked">;
export const HEAD_FONTS = {
  sans: '"Inter", "Segoe UI", system-ui, -apple-system, sans-serif',
  serif: '"Batang", "Noto Serif KR", Georgia, serif',
  mono: 'Consolas, "D2Coding", monospace',
  hand: '"Segoe Print", "Comic Sans MS", cursive',
};

/** 편집·읽기·GPU가 같은 저장 값을 같은 글씨로 해석한다. */
export function headTextStyle(card: HeadStyle) {
  return {
    fontSize: card.fontSize ?? 32, color: card.color || "#e8c341",
    fontFamily: HEAD_FONTS[card.fontFamily ?? "sans"], textAlign: card.align ?? "left",
    fontWeight: card.bold === false ? 500 : 900, fontStyle: card.italic ? "italic" : "normal",
    textDecorationLine: [card.underline && "underline", card.strike && "line-through"].filter(Boolean).join(" ") || "none",
  };
}

export const isLockedHead = (card: SceneCard) => card.kind === "head" && !!card.locked;
