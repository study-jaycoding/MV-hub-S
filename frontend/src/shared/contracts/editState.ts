export interface Box { x: number; y: number; w: number; h: number }
export interface PenStroke {
  kind: "pen";
  erase: boolean;
  color: string;
  size: number; // 그리는 캔버스 px
  points: { x: number; y: number }[];
}
export type ShapeKind = "line" | "arrow" | "rect" | "ellipse";
export interface ShapeItem {
  kind: "shape";
  shape: ShapeKind;
  color: string;
  size: number;
  from: { x: number; y: number };
  to: { x: number; y: number };
}
// 글자 — 누른 자리(at)가 글자 상자의 왼쪽 위. size 는 글자 높이(px). rot = 기울기(도, 화면 시계 방향, 축 = at). 없으면 똑바로.
export interface TextItem {
  kind: "text";
  text: string;
  color: string;
  size: number;
  at: { x: number; y: number };
  rot?: number;
}
export type RegionAction = { kind: "edit"; text: string } | { kind: "color"; color: string } | { kind: "delete" | "bg_remove" };
export interface RegionItem extends Box {
  kind: "region";
  n: number;
  // 도형과 함께 되돌리고 지운다. 화면·프롬프트에 쓸 때 현재 번호를 붙인다.
  ops: (RegionAction & { id: number })[];
}
export type DrawItem = PenStroke | ShapeItem | TextItem | RegionItem;

// 좌표는 축소를 마친 작업 캔버스의 px. 프레임 그림과 추가 참조는 기존 references 순서를 쓴다.
export type EditStateV1 = {
  v: 1;
  w: number;
  h: number;
  prompt: string;
} & (
  | { kind: "image"; items: DrawItem[]; extractRegionN?: number }
  | { kind: "video"; frameTime: number; sheets: { timeSec: number; items: DrawItem[] }[] }
);

export type SavedEditState = EditStateV1 & { model: string; params: Record<string, unknown> };

// 공통 계약은 lib를 불러올 수 없어 초안 화질을 여기서 seedanceDraft와 공유한다.
export const draftResolutions = { seedance_2_5: "480p", kling_4_5_preview: "480p" } as const;

export function exceedsEditLimits(state: SavedEditState): boolean {
  const items = state.kind === "image" ? state.items : state.sheets.flatMap(s => s.items);
  if (items.length > 500) return true;
  let points = 0;
  for (const item of items) {
    if (item.kind !== "pen") continue;
    points += item.points.length;
    if (item.points.length > 5000 || points > 20000) return true;
  }
  const draft = draftResolutions[state.model as keyof typeof draftResolutions];
  const params = draft && state.params.resolution === draft
    ? { ...state.params, draft: true } : state.params;
  return new TextEncoder().encode(JSON.stringify({ ...state, params })).length > 256 * 1024;
}
