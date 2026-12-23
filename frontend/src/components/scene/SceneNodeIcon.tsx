import { COMFY_C } from "../../lib/comfyCardVisuals";
// 캔버스 노드 종류 아이콘 — Tab 메뉴의 색 칸과 네비게이터 칸이 같이 쓴다(Jay 2026-11-02 C안).
//  색은 currentColor 라 바탕에 맞는 색은 쓰는 쪽(scene.css)이 정한다.
//  New 는 빈 노드에 보이는 힉스필드 로고(그림 파일을 마스크로 칠한다), Comfy 는 로고의 C 한 글자(파일은 글자가 이어진 워드마크).
//  KT 는 로고 전체 — 띠는 따로 그려 Tab 메뉴에서만 빨갛게 칠한다(Jay 2026-12-23, 큰 마크는 assets/kt-logo.svg).
import type { ReactNode } from "react";
import type { SceneCardKind } from "../../lib/scenes";
import { CANVAS_TOOL_PATHS } from "../common/ViewIcons";

// 페이지·그리기·표·메모·머리글은 왼쪽 도구 막대와 같은 그림(Jay 12-03 ⑫ — 미니맵·노드 메뉴에 옛 그림이 나왔다)
const LINE_ICONS: Record<Exclude<SceneCardKind, "generation" | "comfy" | "kt">, ReactNode> = {
  page: <path d={CANVAS_TOOL_PATHS.page} />,
  stroke: <path d={CANVAS_TOOL_PATHS.draw} />,
  table: <path d={CANVAS_TOOL_PATHS.table} />,
  memo: <path d={CANVAS_TOOL_PATHS.note} />,
  model: (
    <>
      <path d="M4 7h9M18 7h2M4 17h2M11 17h9" />
      <circle cx="15.5" cy="7" r="2.5" />
      <circle cx="8.5" cy="17" r="2.5" />
    </>
  ),
  text: <path d="M4 8V5h16v3M12 5v14M8.5 19h7" />,
  set: <path d="M3 7.5A2.5 2.5 0 0 1 5.5 5H9l2.5 2.5h7A2.5 2.5 0 0 1 21 10v7a2.5 2.5 0 0 1-2.5 2.5h-13A2.5 2.5 0 0 1 3 17z" />,
  list: <path d="M9 6h12M9 12h12M9 18h12M3.5 6h.5M3.5 12h.5M3.5 18h.5" />,
  render: <path d="M3.5 5.5l8.5 6.5-8.5 6.5zM12.5 5.5L21 12l-8.5 6.5z" />,
  view: (
    <>
      <path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7-10-7-10-7z" />
      <circle cx="12" cy="12" r="3" />
    </>
  ),
  input: <path d="M14 4h4a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2h-4M3 12h12M11 8l4 4-4 4" />,
  output: <path d="M10 4H6a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h4M9 12h12M17 8l4 4-4 4" />,
  head: <path d={CANVAS_TOOL_PATHS.head} />,
  reference: (
    <>
      <rect x="3" y="4" width="18" height="16" rx="2.5" />
      <circle cx="8.5" cy="9.5" r="1.6" />
      <path d="M21 15.5l-4.8-4.8L6 20" />
    </>
  ),
};

export function SceneNodeIcon({ kind, size, stroke = 2.4 }: { kind: SceneCardKind; size: number; stroke?: number }) {
  if (kind === "generation") return <span className="scene-node-logo" style={{ width: size, height: size }} />;
  if (kind === "comfy") {
    return (
      <svg viewBox="-2 0 63 63" width={size} height={size} fill="currentColor" aria-hidden="true">
        <path d={COMFY_C} />
      </svg>
    );
  }
  if (kind === "kt") {
    return (
      <svg viewBox="145 98 657 657" width={size} height={size} fill="currentColor" aria-hidden="true">
        <path d="M161 201C164 190 176 178 189 170H270V425C290 408 315 390 350 390H430L361 477L527 681H418Q400 681 386 664L270 522V650Q268 676 244 681H161ZM556 200C559 188 571 177 584 170H664V299H556ZM556 390H664V560Q666 590 695 592H770V655Q766 678 743 681H645C595 679 557 642 556 592Z" />
        <path className="scene-kt-band" d="M283 413L348 333Q374 300 412 299H705Q760 298 786 272V348Q780 388 715 390H350Q310 392 283 413Z" />
      </svg>
    );
  }
  return (
    <svg
      viewBox="0 0 24 24"
      width={size}
      height={size}
      fill="none"
      stroke="currentColor"
      strokeWidth={stroke}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      {LINE_ICONS[kind]}
    </svg>
  );
}
