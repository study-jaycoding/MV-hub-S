import type { Ctx2D } from "../boardCanvasDraw";
import { defineBoardKind } from "./define";

const FONT = '"Inter", "Segoe UI", system-ui, -apple-system, sans-serif';
const ACCENT = "#c4e84a", MUTED = "#8b909c", TEXT = "#f3f4f6";
const COLORS: Record<string, string> = { reference: "#7fa9ff", model: "#ffb84d", text: "#b57aff", list: ACCENT, page: ACCENT,
  view: "#61eaff", output: "#7f8a9c", input: "#7f8a9c", set: "#e8c341", head: "#e8c341", render: "#4dd6c4" };

export const page = defineBoardKind({
  kind: "page",
  build(card, _box, ctx) {
    if (!ctx.kinds) return null;
    const data = ctx.kinds.page(card), t = ctx.kinds.translate;
    return { exists: !!data.page, name: data.page?.name || "", childCount: data.childCount, nodeCount: data.nodeCount,
      generationCount: data.generationCount, preview: data.preview, label: t("Page"), empty: t("더블클릭해 들어가기"),
      missing: [t("페이지를 찾을 수 없습니다"), t("지워졌거나 아직 받지 못했어요"), t("이 카드는 지워도 됩니다")] };
  },
  appearance: data => data,
  sources: () => [],
  rules: data => ({ color: ACCENT, radius: 16, transparentBody: false, border: "default", ports: [], hitShape: { kind: "rect" },
    // shortcut: P0 이름표는 선택 때만 표시, 항상 표시·축소 하한은 공통 이름표 계약 확장 때 연결.
    label: { w: 41 + data.label.length * 8, h: 26, appearance: data.label, sources: [], draw(g) {
      g.save();
      g.fillStyle = "rgba(34,40,25,0.9472)";
      g.beginPath(); g.roundRect(0, 0, 41 + data.label.length * 8, 26, 8); g.fill();
      icon(g, "page", 11, 6, 14, ACCENT);
      g.font = `800 13px ${FONT}`; g.fillStyle = ACCENT; g.textAlign = "left"; g.textBaseline = "middle";
      g.fillText(data.label, 30, 13); g.restore();
    } },
  }),
  draw(g, data, box) {
    const { x, y, w, h } = box;
    g.save(); g.beginPath(); g.roundRect(x, y, w, h, 16); g.clip();
    g.fillStyle = data.exists ? "#202123" : "#121316"; g.fillRect(x, y, w, h);
    if (!data.exists) {
      g.strokeStyle = MUTED; g.lineWidth = 2; g.setLineDash([6, 4]);
      g.beginPath(); g.roundRect(x + 1, y + 1, Math.max(0, w - 2), Math.max(0, h - 2), 15); g.stroke();
      g.textAlign = "center"; g.textBaseline = "middle";
      data.missing.forEach((line, i) => {
        g.font = `${i ? 400 : 700} ${i ? 12 : 16}px ${FONT}`; g.fillStyle = i ? MUTED : TEXT;
        g.fillText(line, x + w / 2, y + h / 2 - 28 + i * 28);
      });
      g.restore(); return;
    }
    // PageCard footer: 여백 9+10, 이름 22, 간격 5, 통계 글줄 14.
    const px = x + 2, py = y + 2, pw = Math.max(0, w - 4), ph = Math.max(0, h - 64);
    g.save(); g.beginPath(); g.roundRect(px, py, pw, ph, [14, 14, 0, 0]); g.clip();
    g.fillStyle = "#131416"; g.fillRect(px, py, pw, ph);
    if (data.preview) {
      const [vx, vy, vw, vh] = data.preview.viewBox.split(/\s+/).map(Number);
      const scale = Math.min(pw * .86 / vw, ph * .82 / vh);
      if (Number.isFinite(scale) && scale > 0) {
        g.save(); g.translate(px + (pw - vw * scale) / 2, py + (ph - vh * scale) / 2); g.scale(scale, scale); g.translate(-vx, -vy);
        if (data.preview.links) { g.strokeStyle = "#3f4652"; g.lineWidth = 1.4 / scale; g.stroke(new Path2D(data.preview.links)); }
        for (const [kind, path] of data.preview.boxes) {
          const shape = new Path2D(path);
          g.fillStyle = "#262a31"; g.fill(shape);
          g.globalAlpha = .6; g.strokeStyle = COLORS[kind] || "#40557d"; g.lineWidth = 1 / scale; g.stroke(shape); g.globalAlpha = 1;
        }
        g.restore();
      }
    } else {
      g.font = `400 12px ${FONT}`; g.fillStyle = MUTED; g.textAlign = "center"; g.textBaseline = "middle";
      g.fillText(data.empty, x + w / 2, py + ph / 2);
    }
    g.restore();
    g.fillStyle = "rgba(255,255,255,0.13)"; g.fillRect(px, py + ph - 1, pw, 1);
    const tx = x + 14, ty = py + ph + 20, nameWidth = Math.max(0, pw - 24 - 26);
    g.font = `700 14px ${FONT}`; g.fillStyle = TEXT; g.textAlign = "left"; g.textBaseline = "middle";
    // 연필은 숨겨도 자리 22+4px를 차지한다. 긴 이름은 말줄임표 없이 마지막 24px만 흐리게.
    const overflow = g.measureText(data.name).width > nameWidth;
    g.save(); g.beginPath(); g.rect(tx, ty - 11, Math.max(0, nameWidth - (overflow ? 24 : 0)), 22); g.clip(); g.fillText(data.name, tx, ty); g.restore();
    if (overflow) for (let i = 0; i < Math.min(24, nameWidth); i++) {
      g.save(); g.beginPath(); g.rect(tx + Math.max(0, nameWidth - 24) + i, ty - 11, 1, 22); g.clip();
      g.globalAlpha = 1 - (i + .5) / 24; g.fillText(data.name, tx, ty); g.restore();
    }
    let sx = tx;
    const stats: Array<["node" | "generation" | "page", number]> = [["node", data.nodeCount], ["generation", data.generationCount]];
    if (data.childCount) stats.push(["page", data.childCount]);
    for (const [kind, count] of stats) {
      icon(g, kind, sx, ty + 16, 13, MUTED);
      g.font = `600 12px ${FONT}`; g.fillStyle = TEXT; g.textAlign = "left"; g.textBaseline = "middle";
      g.fillText(String(count), sx + 17, ty + 22.5);
      sx += 29 + g.measureText(String(count)).width;
    }
    g.restore();
  },
});

// ViewIcons의 같은 24×24 경로. 순수 그리기 층에 React 컴포넌트를 가져오지 않는다.
function icon(g: Ctx2D, kind: "node" | "generation" | "page", x: number, y: number, size: number, color: string) {
  g.save(); g.translate(x, y); g.scale(size / 24, size / 24);
  g.strokeStyle = color; g.fillStyle = color; g.lineWidth = 2; g.lineCap = "round"; g.lineJoin = "round";
  if (kind === "node") {
    g.beginPath(); g.roundRect(5, 6, 14, 12, 2.7); g.stroke();
    for (const cx of [5, 19]) { g.beginPath(); g.arc(cx, 12, 2, 0, Math.PI * 2); g.fill(); g.stroke(); }
  } else g.stroke(new Path2D(kind === "page" ? "M8 3h12v15H8zM4 7v14h12" : "M12 3.75l2.1 6.15 6.15 2.1-6.15 2.1L12 20.25l-2.1-6.15L3.75 12l6.15-2.1z"));
  g.restore();
}
