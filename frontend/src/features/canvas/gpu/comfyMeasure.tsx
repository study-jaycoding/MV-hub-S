import type { ComfyLayout, ComfyRect, ComfyTextLayout } from "../../../lib/boardDraw/comfy";
import type { GpuMeasureModule } from "./gpuMeasureRegistry";

/** 화면 밖 실제 본문을 잰다. 글자 좌표는 카드 기준으로 돌려줘 이동·줌이 지문에 섞이지 않는다. */
export function readComfyLayout(element: HTMLDivElement): { comfy: ComfyLayout } {
  const origin = element.getBoundingClientRect();
  const sx = origin.width / element.offsetWidth || 1, sy = origin.height / element.offsetHeight || 1;
  const rect = (node: Element): ComfyRect => {
    const r = node.getBoundingClientRect();
    return { x: (r.left - origin.left) / sx, y: (r.top - origin.top) / sy, w: r.width / sx, h: r.height / sy };
  };
  const find = (selector: string) => { const node = element.querySelector(selector); return node ? rect(node) : undefined; };
  const text = (node: Element): ComfyTextLayout => {
    const box = rect(node), style = getComputedStyle(node);
    const lines: ComfyTextLayout["lines"] = [];
    const walker = document.createTreeWalker(node, NodeFilter.SHOW_TEXT);
    const range = document.createRange();
    // 줄바꿈·한글·비례 글꼴의 실제 줄을 읽고, 보이는 120px 밖의 긴 결과는 더 재지 않는다.
    let next: Node | null;
    while ((next = walker.nextNode())) {
      const value = next.textContent || "";
      for (let i = 0; i < value.length; i++) {
        range.setStart(next, i); range.setEnd(next, i + 1);
        const r = range.getBoundingClientRect();
        const y = (r.top - origin.top) / sy;
        if (y > box.y + box.h) break;
        if (!r.width && !r.height) continue;
        const last = lines[lines.length - 1];
        if (last && Math.abs(last.y - y) < .5) last.text += value[i];
        else lines.push({ text: value[i], x: (r.left - origin.left) / sx, y, h: r.height / sy });
      }
    }
    return { box, lines, font: style.font || `${style.fontWeight} ${style.fontSize} ${style.fontFamily}`, color: style.color };
  };
  const status = element.querySelector(".scene-comfynode-status");
  return { comfy: {
    texts: [...element.querySelectorAll(".scene-comfynode-outtext-body")].map(text),
    fail: find(".scene-comfynode-fail"),
    failTexts: [...element.querySelectorAll(".scene-comfynode-fail > span, .scene-comfynode-fail > button")].map(text),
    more: find(".scene-comfynode-fail .more"), mini: find(".scene-comfynode-mini"),
    generation: find(".scene-comfynode-genwrap"), previews: [...element.querySelectorAll(".scene-comfynode-preview")].map(rect),
    empty: find(".scene-comfynode-empty-logo"), status: status ? text(status) : undefined,
  } };
}

export const comfyMeasure: GpuMeasureModule = {
  kind: "comfy",
  create(card, context) {
    // 총괄 연결 대기: SceneBoard의 legacyNode가 Comfy 읽기 본문도 공급한 뒤 등록한다.
    // 지금 P0는 reference 외에는 HeadCard를 돌려주므로 여기서 먼저 등록하면 잘못 잰다.
    return { className: "scene-card-comfy", width: context.widthOf(card), style: { height: card.h ?? 130 },
      node: context.legacyNode(card), readExtra: readComfyLayout };
  },
};
