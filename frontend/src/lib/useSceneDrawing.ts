import { useCallback, useLayoutEffect, useRef, type RefObject } from "react";
import type { SceneCard } from "./scenes";
import type { BeginSceneDrag } from "./useSceneDragSession";
import { addStrokePoint, strokeFromPoints, strokeGeometry, strokeHit } from "./sceneStroke";

export function useSceneDrawing(options: {
  target: unknown; beginDrag: BeginSceneDrag; pathRef: RefObject<SVGPathElement>;
  settings: { tool: "pen" | "eraser"; width: 2 | 6; color: string };
  toCanvas: (x: number, y: number) => { x: number; y: number }; zoom: () => number;
  strokes: SceneCard[]; eligible: (id: string) => boolean; valid: () => boolean;
  element: (id: string) => HTMLElement | undefined;
  previewErased?: (ids: ReadonlySet<string>) => void;
  hold: () => void; release: () => void; create: (card: SceneCard) => void; remove: (ids: string[]) => void;
}) {
  const latest = useRef(options); latest.current = options;
  const cleanup = useRef<(() => void) | null>(null);
  useLayoutEffect(() => () => cleanup.current?.(), [options.target]);
  return useCallback((event: { clientX: number; clientY: number }) => {
    const start = latest.current, target = start.target, settings = start.settings;
    const points: number[] = [], touched = new Map<string, { element?: HTMLElement; opacity: string }>();
    let previous = start.toCanvas(event.clientX, event.clientY), closed = false;
    const valid = () => latest.current.target === target && latest.current.valid();
    const collect = (e: { clientX: number; clientY: number }, final = false) => {
      if (!valid()) return;
      const point = latest.current.toCanvas(e.clientX, e.clientY);
      if (settings.tool === "pen") addStrokePoint(points, point.x, point.y, final);
      else for (const card of latest.current.strokes) {
        if (touched.has(card.id) || !latest.current.eligible(card.id) || !strokeHit(card, previous, point, 5 / latest.current.zoom())) continue;
        const element = latest.current.element(card.id);
        touched.set(card.id, { element, opacity: element?.style.opacity ?? "" });
        if (element) element.style.opacity = "0.2";
        latest.current.previewErased?.(new Set(touched.keys()));
      }
      previous = point;
    };
    const paint = () => {
      if (!valid() || settings.tool !== "pen") return;
      const card = strokeFromPoints("preview", points, settings.width, settings.color), path = latest.current.pathRef.current;
      if (card && path) {
        const d = strokeGeometry(card).path, transform = `translate(${card.x} ${card.y})`;
        if (path.getAttribute("d") !== d) path.setAttribute("d", d);
        if (path.getAttribute("transform") !== transform) path.setAttribute("transform", transform);
      }
    };
    const end = (save: boolean) => {
      if (closed) return;
      closed = true; cleanup.current = null;
      latest.current.pathRef.current?.removeAttribute("d");
      for (const { element, opacity } of touched.values()) if (element) element.style.opacity = opacity;
      latest.current.previewErased?.(new Set());
      latest.current.release();
      if (!save || !valid()) return;
      if (settings.tool === "pen") {
        const card = strokeFromPoints("preview", points, settings.width, settings.color);
        if (card) latest.current.create(card);
      } else latest.current.remove([...touched.keys()].filter(id => latest.current.eligible(id)));
    };
    cleanup.current?.(); cleanup.current = () => end(false);
    const path = start.pathRef.current;
    path?.setAttribute("stroke", settings.color); path?.setAttribute("stroke-width", String(settings.width));
    collect(event);
    start.hold();
    start.beginDrag(paint, e => { collect(e, true); end(true); }, () => end(true), undefined, () => end(false), collect);
  }, []);
}
