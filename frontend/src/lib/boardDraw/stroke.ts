import { normalizeStrokeCard, strokeGeometry } from "../sceneStroke";
import { defineBoardKind } from "./define";

export const stroke = defineBoardKind({
  kind: "stroke",
  build(card) {
    try {
      const safe = normalizeStrokeCard(card);
      return { ...strokeGeometry(safe), color: safe.color, width: safe.stroke.width };
    } catch { return null; } // DOM처럼 손상된 원문은 고치거나 저장하지 않는다.
  },
  draw(g, data, box) {
    g.save();
    g.translate(box.x, box.y);
    g.strokeStyle = data.color;
    g.lineWidth = data.width;
    g.lineCap = "round";
    g.lineJoin = "round";
    g.stroke(new Path2D(data.path));
    g.restore();
  },
  sources: () => [],
  appearance: data => data,
  rules: data => ({ bleed: { over: true, top: 4, right: 4, bottom: 4, left: 4, appearance: null,
    draw(g, box, selected) {
      if (!selected) return;
      g.save(); g.strokeStyle = "#c4e84a"; g.lineWidth = 1; g.setLineDash([3, 3]);
      g.beginPath(); g.roundRect(box.x - 3.5, box.y - 3.5, box.w + 7, box.h + 7, 15.5); g.stroke(); g.restore();
    } }, transparentBody: true, border: "none", ports: [], label: null,
    hitShape: { kind: "path", path: data.path, width: data.width, segments: data.segments } }),
});
