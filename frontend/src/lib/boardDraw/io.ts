import { sceneIoDisplay } from "../sceneIoDisplay";
import type { BoardBuildContext, Ctx2D } from "../boardCanvasDraw";
import type { SceneCard } from "../scenes";
import { defineBoardKind } from "./defineBoardKind";
import type { BoardKindModule } from "./types";

const FONT = '"Inter", "Segoe UI", system-ui, -apple-system, sans-serif';
const COLORS = { model: "#ffb84d", text: "#b57aff", ref: "#7fa9ff", none: "#7f8a9c" };
const displayOf = (card: SceneCard, ctx: BoardBuildContext) => ctx.kinds
  ? sceneIoDisplay(card, ctx.kinds.cards, ctx.cardsById, ctx.kinds.edges) : null;

function build(card: SceneCard, _box: unknown, ctx: BoardBuildContext) {
  const display = displayOf(card, ctx);
  if (!display) return null; // 풀어 둔 연결로는 무선 채널의 원래 소스를 찾을 수 없다.
  const measured = ctx.measurement?.(card)?.extra;
  return { ...display,
    headerHeight: typeof measured?.headerHeight === "number" && measured.headerHeight > 0 ? measured.headerHeight : 19,
    chipWidth: typeof measured?.chipWidth === "number" && measured.chipWidth > 0 ? measured.chipWidth : null };
}

function round(g: Ctx2D, x: number, y: number, w: number, h: number, r: number) {
  g.beginPath(); g.roundRect(x, y, Math.max(0, w), Math.max(0, h), r);
}

const io: Omit<BoardKindModule<NonNullable<ReturnType<typeof build>>>, "kind"> = {
  build,
  draw(g, data, { x, y, w, h }) {
    const color = COLORS[data.tone];
    g.save();
    round(g, x, y, w, h, 14); g.fillStyle = "#0c0d11"; g.fill();
    round(g, x + 2, y + 2, w - 4, h - 4, 10); g.clip();
    g.globalAlpha = 0.15; g.fillStyle = color; g.fillRect(x + 2, y + 2, w - 4, h - 4); g.globalAlpha = 1;
    g.fillStyle = color; g.fillRect(x + 2, y + 2, w - 4, data.headerHeight);
    g.font = `900 11px ${FONT}`; g.fillStyle = "#06101f"; g.textAlign = "left"; g.textBaseline = "middle";
    // 머리 줄의 letter-spacing: .1em — Ctx2D에 없는 속성 대신 글자 사이를 같은 간격으로 띄운다.
    let tx = x + 9;
    for (const ch of data.title) { g.fillText(ch, tx, y + 2 + data.headerHeight / 2); tx += g.measureText(ch).width + 1.1; }
    g.font = `${data.placeholder ? 600 : 800} 12px ${FONT}`;
    const cw = Math.min(Math.max(0, w - 20), data.chipWidth ?? g.measureText(data.text).width + 20);
    const cx = data.direction === "in" ? x + w - 10 - cw : x + 10;
    const cy = y + 2 + data.headerHeight + (h - 4 - data.headerHeight - 20) / 2;
    round(g, cx + 0.5, cy + 0.5, cw - 1, 19, 8);
    g.fillStyle = color; g.globalAlpha = 0.22; g.fill(); g.globalAlpha = 1;
    g.strokeStyle = color; g.lineWidth = 1; g.stroke();
    g.beginPath(); g.rect(cx + 10, cy + 1, Math.max(0, cw - 20), 18); g.clip();
    // inline-flex 본문은 DOM에서도 한 줄로 잘린다(줄바꿈·글자 축소 없음).
    g.fillStyle = data.placeholder ? "#8b909c" : "#f3f4f6";
    g.fillText(data.text.replace(/\s+/g, " "), cx + 10, cy + 10);
    g.restore();
  },
  sources: () => [],
  appearance: data => data,
  rules: data => ({ transparentBody: false, border: "default", color: "#8aa0bf", radius: 14, label: null,
    ports: [{ side: data.direction === "in" ? "out" : "in" }], resultCount: 0, hitShape: { kind: "rect" } }),
  measurement: (card, ctx) => { const display = displayOf(card, ctx); return display ? JSON.stringify(display) : null; },
};

export const input = defineBoardKind({ kind: "input", ...io });
export const output = defineBoardKind({ kind: "output", ...io });
