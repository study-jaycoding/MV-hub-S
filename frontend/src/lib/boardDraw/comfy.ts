import { defineBoardKind } from "./define";
import type { BoardBox, BoardPort } from "./types";
import type { BoardBuildContext, Ctx2D, ImageOf } from "../boardCanvasDraw";
import { comfyBound, comfyDeclaredKinds, comfyInputPorts, comfyOutputMedia, comfyPortDelta, comfyTextKeys } from "../sceneEdges";
import { comfyMiniGraph, COMFY_C } from "../comfyCardVisuals";
import { parseComfyWorkflow } from "../comfyWorkflow";
import { displayThumb } from "../media";
import { ownEntry } from "../ownEntry";
import { shownVariantCount, type SceneCard } from "../scenes";
import comfyLogo from "../../assets/comfy-logo.svg";

const COLOR = "#c4e84a";
const FONT = '"Inter", "Segoe UI", system-ui, -apple-system, sans-serif';
const miniCache = new Map<string, ReturnType<typeof comfyMiniGraph>>();
function miniOf(content: string) {
  if (miniCache.has(content)) return miniCache.get(content)!;
  const mini = comfyMiniGraph(parseComfyWorkflow(content));
  // 최근 워크플로만 보관한다. 그리기·측정 지문이 같은 JSON을 다시 해석하지 않게 한다.
  if (miniCache.size >= 32) miniCache.delete(miniCache.keys().next().value!);
  miniCache.set(content, mini);
  return mini;
}
export interface ComfyRect { x: number; y: number; w: number; h: number }
export interface ComfyTextLine { text: string; x: number; y: number; h: number }
export interface ComfyTextLayout { box: ComfyRect; lines: ComfyTextLine[]; font: string; color: string }
export interface ComfyLayout {
  texts: ComfyTextLayout[];
  fail?: ComfyRect;
  failTexts: ComfyTextLayout[];
  more?: ComfyRect;
  mini?: ComfyRect;
  generation?: ComfyRect;
  previews: ComfyRect[];
  empty?: ComfyRect;
  status?: ComfyTextLayout;
}

export function comfyNeedsDom(card: SceneCard, ctx: BoardBuildContext): boolean {
  const state = ctx.kinds?.comfy(card);
  return !!(state?.loadingWorkflow || (state?.runtimeRunning
    ?? (state?.runningStore || state?.runningLocal || (state?.card ?? card).comfyCfg?.status === "running")));
}

function buildComfy(card: SceneCard, box: BoardBox, ctx: BoardBuildContext) {
  const state = ctx.kinds?.comfy(card);
  const shown = state?.card ?? card, display = state?.displayCard ?? shown, cfg = shown.comfyCfg;
  const outputs = cfg?.outputs || (cfg?.output?.url ? [{ kind: cfg.output.kind, url: cfg.output.url }] : []);
  const texts = outputs.filter(o => o.kind === "text").map(o => o.text || "");
  const repId = shown.genId || shown.genIds?.[shown.genIds.length - 1];
  const rep = repId ? ownEntry(ctx.genData, repId) : undefined;
  const full = !!cfg?.content && cfg.status !== "failed" && !!rep && !texts.length;
  const generation = rep ? ctx.generationBody?.({ ...shown, genId: repId },
    { id: "", x: 0, y: 0, w: Math.max(96, box.w - (full ? 4 : 20)), h: full ? Math.max(60, box.h - 4) : 150 }) ?? null : null;
  const previews = rep ? [] : outputs.filter(o => (o.kind === "image" || o.kind === "video") && o.url)
    .map(o => ({ src: o.kind === "video" ? displayThumb(o.url!, 512) : o.url!, video: o.kind === "video" }));
  const inputPorts = comfyInputPorts(display.comfyCfg, state?.metadata);
  const bound = comfyBound(display.comfyCfg), textInput = comfyTextKeys(display.comfyCfg).size > 0;
  const gap = Math.min(26, Math.max(8, (display.h ?? 130) - 16));
  const colors = { ref: "#7fa9ff", text: "#b57aff", set: "#e8c341" };
  const ports: BoardPort[] = bound ? inputPorts.map(port => ({ side: "in", key: port.key,
    dy: comfyPortDelta(display, port.key, state?.metadata), enabled: display.comfyCfg?.inputBindingVersion === 3 ? port.enabled : true,
    color: port.lane === "ref" && port.key && display.comfyCfg?.inputBindingVersion !== 3 ? COLOR : colors[port.lane] }))
    : [{ side: "in", key: "", dy: textInput ? -gap / 2 : 0, color: textInput ? colors.ref : COLOR },
      ...(textInput ? [{ side: "in" as const, key: "text", dy: gap / 2, color: colors.text }] : []),
      { side: "in", key: "$set", dy: comfyPortDelta(shown, "$set", state?.metadata), color: colors.set }];
  const declared = comfyDeclaredKinds(cfg?.content);
  const outColor = shown.genIds?.length || shown.genId ? COLOR : declared.media || declared.text
    ? declared.media ? colors.ref : colors.text : comfyOutputMedia(shown).length ? colors.ref : cfg?.outputs?.length ? colors.text : COLOR;
  ports.push({ side: "out", color: outColor });
  const mini = cfg?.content && (!cfg.status || cfg.status === "idle") && !cfg.outputs?.length && !cfg.output?.url && !shown.genId && !shown.genIds?.length
    ? miniOf(cfg.content) : null;
  return { configured: !!cfg?.content, status: cfg?.status, error: cfg?.error?.split("\n").map(s => s.trim()).find(Boolean) || "",
    hasError: !!cfg?.error, texts, previews, generation, full, mini, ports, resultCount: shownVariantCount(shown, ctx.genData, ctx.genMissing),
    layout: ctx.measurement?.(card)?.extra?.comfy as ComfyLayout | undefined,
    // 팝업 값·입력 상태·알림도 같은 표시 문맥을 쓴다. 선택 전의 본문에는 새 줄을 보태지 않는다.
    inputs: [display.comfyCfg?.paramValues, cfg?.params, cfg?.paramExposed, cfg?.inputRoles, cfg?.inputNodes, cfg?.inputNodeOf,
      inputPorts, state ? [...state.choices] : [], state?.notice],
    name: cfg?.name, lastViewed: ctx.lastViewedCardId === card.id,
    idle: ctx.kinds?.translate("대기") ?? "대기", failed: ctx.kinds?.translate("실패") ?? "실패" };
}
type ComfyDraw = ReturnType<typeof buildComfy>;

function panel(g: Ctx2D, r: ComfyRect, fill: unknown, radius = 6, stroke?: string) {
  g.beginPath(); g.roundRect(r.x, r.y, Math.max(0, r.w), Math.max(0, r.h), radius); g.fillStyle = fill; g.fill();
  if (stroke) { g.strokeStyle = stroke; g.lineWidth = 1; g.stroke(); }
}
function text(g: Ctx2D, value: string, x: number, y: number, size = 11, color = "#e6e8ec", weight = 400, align: CanvasTextAlign = "left") {
  g.font = `${weight} ${size}px ${FONT}`; g.textBaseline = "middle"; g.textAlign = align; g.fillStyle = color; g.fillText(value, x, y);
}
function measuredText(g: Ctx2D, layout: ComfyTextLayout) {
  g.save(); g.beginPath(); g.rect(layout.box.x, layout.box.y, layout.box.w, layout.box.h); g.clip();
  g.font = layout.font; g.fillStyle = layout.color; g.textBaseline = "middle"; g.textAlign = "left";
  for (const line of layout.lines) g.fillText(line.text, line.x, line.y + line.h / 2);
  g.restore();
}
function wrap(g: Ctx2D, value: string, width: number, maxLines: number): string[] {
  const lines: string[] = [];
  for (const paragraph of value.split("\n")) {
    let line = "";
    for (const c of paragraph) {
      if (line && g.measureText(line + c).width > width) { lines.push(line); line = ""; if (lines.length === maxLines) return lines; }
      line += c;
    }
    lines.push(line); if (lines.length === maxLines) return lines;
  }
  return lines;
}
function image(g: Ctx2D, source: CanvasImageSource | null, r: ComfyRect) {
  if (!source || r.w <= 0 || r.h <= 0) return;
  const img = source as HTMLImageElement;
  const scale = Math.min(r.w / (img.naturalWidth || img.width || r.w), r.h / (img.naturalHeight || img.height || r.h));
  const w = (img.naturalWidth || img.width || r.w) * scale, h = (img.naturalHeight || img.height || r.h) * scale;
  g.drawImage(source, r.x + (r.w - w) / 2, r.y + (r.h - h) / 2, w, h);
}
function drawComfy(g: Ctx2D, data: ComfyDraw, box: BoardBox, imageOf: ImageOf) {
  g.save(); g.translate(box.x, box.y);
  panel(g, { x: 0, y: 0, w: box.w, h: box.h }, "#0c0d11", 12);
  g.beginPath(); g.roundRect(2, 2, Math.max(0, box.w - 4), Math.max(0, box.h - 4), 10); g.clip();
  const layout = data.layout;
  if (!data.configured) {
    const innerW = Math.max(0, box.w - 32), innerH = Math.max(0, box.h - 32);
    g.globalAlpha = 0.16; g.filter = "grayscale(1) brightness(1.7)";
    image(g, imageOf(comfyLogo), layout?.empty ?? { x: (box.w - innerW * .82) / 2, y: (box.h - innerH * .55) / 2, w: innerW * .82, h: innerH * .55 });
    g.restore(); return;
  }
  let y = 8;
  const width = Math.max(1, box.w - 20);
  data.texts.forEach((value, index) => {
    g.font = `400 11px ${FONT}`;
    const lines = wrap(g, value, Math.max(1, width - 18), 8); // 글 결과는 DOM처럼 높이 120px에서 잘린다.
    const r = layout?.texts[index]?.box ?? { x: 10, y, w: width, h: Math.min(120, lines.length * 15.4 + 14) };
    panel(g, r, "#0c0e12", 6, "#303642");
    if (layout?.texts[index]) measuredText(g, layout.texts[index]);
    else {
      g.save(); g.beginPath(); g.rect(r.x + 9, r.y + 7, r.w - 18, r.h - 14); g.clip();
      lines.forEach((line, i) => text(g, line, r.x + 9, r.y + 14.7 + i * 15.4)); g.restore();
    }
    panel(g, { x: r.x + r.w - 26, y: r.y + 3, w: 23, h: 19 }, "rgba(20,22,27,.85)", 4, "#303642");
    text(g, "⧉", r.x + r.w - 14.5, r.y + 12.5, 11, "#8b909c", 400, "center");
    y = r.y + r.h + 6;
  });
  if (data.generation) {
    const r = layout?.generation ?? { x: data.full ? 2 : 10, y: data.full ? 2 : y, w: data.generation.item.w, h: data.generation.item.h };
    // 한 겹은 HistoryBoardNode의 테두리가 0이라 기존 생성 그리기의 안쪽 2px를 바깥으로 뺀다.
    data.generation.draw(g, { id: "", ...(data.full ? { x: r.x - 2, y: r.y - 2, w: r.w + 4, h: r.h + 4 } : r) }, imageOf);
    y = r.y + r.h + 6;
  }
  data.previews.forEach((preview, index) => {
    const source = preview.src ? imageOf(preview.src) : null, img = source as HTMLImageElement | null;
    const naturalH = img && (img.naturalWidth || img.width) ? width * (img.naturalHeight || img.height) / (img.naturalWidth || img.width) : 120;
    const r = layout?.previews[index]?.h ? layout.previews[index] : { x: 10, y, w: width, h: Math.min(120, naturalH) };
    g.save(); panel(g, r, "#05060a", 8); g.clip(); image(g, source, r); g.restore(); y = r.y + r.h + 6;
  });
  if (data.mini) {
    const r = layout?.mini ?? { x: 10, y, w: width, h: Math.max(40, box.h - y - 8) };
    const [, , mw, mh] = data.mini.viewBox.split(" ").map(Number);
    const scale = Math.min(r.w / mw, r.h / mh);
    g.save(); g.translate(r.x + (r.w - mw * scale) / 2, r.y + (r.h - mh * scale) / 2); g.scale(scale, scale);
    g.strokeStyle = "#3f4652"; g.lineWidth = 1.4 / scale;
    for (const path of [...data.mini.links, ...data.mini.tails]) g.stroke(new Path2D(path));
    for (const node of data.mini.nodes) {
      panel(g, node, "#262a31", node.out ? 4 : 3);
      g.strokeStyle = node.out ? "rgba(196,232,74,.55)" : "#353a43"; g.lineWidth = 1 / scale; g.stroke();
    }
    g.restore();
  } else if (data.status === "failed") {
    const r = layout?.fail ?? { x: 10, y, w: width, h: Math.max(110, box.h - y - 8) };
    // 실제 Canvas2D 기능. 공통 Ctx2D의 최소 목록에는 그라데이션 생성만 빠져 있다.
    const length = r.w * .5 + r.h * Math.sqrt(3) / 2;
    const gradient = (g as CanvasRenderingContext2D).createLinearGradient(r.x + r.w / 2 - length / 4, r.y + r.h / 2 - length * Math.sqrt(3) / 4,
      r.x + r.w / 2 + length / 4, r.y + r.h / 2 + length * Math.sqrt(3) / 4);
    gradient.addColorStop(0, "rgba(74,16,22,.96)"); gradient.addColorStop(1, "rgba(26,8,11,.96)"); panel(g, r, gradient, 9);
    if (layout?.failTexts.length) {
      if (layout.more) panel(g, layout.more, "rgba(0,0,0,.25)", 99, "rgba(255,91,91,.55)");
      layout.failTexts.forEach(line => measuredText(g, line));
    } else {
      g.font = `600 10.5px ${FONT}`;
      const why = data.hasError ? wrap(g, data.error, Math.max(1, r.w - 16), Infinity) : [];
      const total = 67.4 + (data.hasError ? why.length * 14.175 + 35 : 0), top = r.y + (r.h - total) / 2;
      text(g, "⚠", r.x + r.w / 2, top + 23, 46, "#ff5b5b", 800, "center");
      text(g, data.failed, r.x + r.w / 2, top + 59.7, 11, "#ff9a9a", 800, "center");
      if (data.hasError) {
        why.forEach((line, i) => text(g, line, r.x + r.w / 2, top + 80.4875 + i * 14.175, 10.5, "#f2b3b3", 600, "center"));
        const buttonY = top + 81.4 + why.length * 14.175;
        panel(g, { x: r.x + (r.w - 65) / 2, y: buttonY, w: 65, h: 21 }, "rgba(0,0,0,.25)", 10.5, "rgba(255,91,91,.55)");
        text(g, "상세 정보", r.x + r.w / 2, buttonY + 10.5, 10.5, "#ffb0b0", 800, "center");
      }
    }
  } else if (data.status !== "done" && !data.full) {
    if (layout?.status) measuredText(g, layout.status);
    else text(g, data.idle, box.w / 2, (y + box.h - 8) / 2, 11, data.status === "running" ? COLOR : "#8b909c", 800, "center");
  }
  if (data.lastViewed) {
    g.font = `500 13px ${FONT}`;
    const w = g.measureText("Last viewed").width + 40, x = (box.w - w) / 2, cy = box.h / 2;
    panel(g, { x, y: cy - 12, w, h: 24 }, "rgba(8,9,12,.34)", 12, "rgba(255,255,255,.14)");
    g.save(); g.translate(x + 10, cy - 6.5); g.scale(13 / 24, 13 / 24); g.strokeStyle = COLOR; g.lineWidth = 2;
    g.stroke(new Path2D("M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7z"));
    g.beginPath(); g.arc(12, 12, 3, 0, Math.PI * 2); g.stroke(); g.restore();
    text(g, "Last viewed", x + 29, cy - 1, 13, COLOR, 500);
  }
  g.restore();
}

export const comfy = defineBoardKind({
  kind: "comfy", build: buildComfy, draw: drawComfy,
  sources: data => [...(!data.configured ? [comfyLogo] : []), ...data.previews.map(p => p.src).filter((src): src is string => !!src), ...(data.generation?.sources ?? [])],
  appearance: data => ({ ...data, generation: data.generation?.item ?? null }),
  measurement: (card, ctx) => {
    const shown = ctx.kinds?.comfy(card).card ?? card, repId = shown.genId || shown.genIds?.[shown.genIds.length - 1];
    return JSON.stringify([card.w, card.h, repId && ownEntry(ctx.genData, repId),
      buildComfy(card, { id: "", x: 0, y: 0, w: card.w ?? 260, h: card.h ?? 130 }, { ...ctx, measurement: undefined, generationBody: undefined })]);
  },
  requiresDom: comfyNeedsDom,
  rules: data => ({ transparentBody: false, border: "default", color: COLOR, radius: 12, ports: data.ports,
    resultCount: data.resultCount, hitShape: { kind: "rect" },
    label: { w: 28, h: 26, appearance: COLOR, sources: [], draw: g => {
      panel(g, { x: 0, y: 0, w: 28, h: 26 }, "rgba(34,40,25,.9472)", 8);
      g.save(); g.translate(6 + 2 * 16 / 63, 5); g.scale(16 / 63, 16 / 63); g.fillStyle = COLOR; g.fill(new Path2D(COMFY_C)); g.restore();
    } } }),
});
