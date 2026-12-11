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
  rules: data => ({ transparentBody: true, border: "none", ports: [], label: null,
    hitShape: { kind: "path", path: data.path, width: data.width, segments: data.segments } }),
});
