// 사용량 화면의 모델 색 — 먼저 나온 모델 코드부터 하나씩 받아, 기간·필터를 바꿔도 같은 모델은 같은 색이다.
import { modelDisplayName } from "./modelCatalog";

const COLORS = ["#ff7a0a", "#00c4a0", "#4d8dff", "#e0559a", "#f0c04a", "#c3a6ff", "#a8704a"];
export const OTHER_MODEL_COLOR = "#8b909c";

// 그래프와 표는 기간이 달라 색 자리를 따로 쓴다 — 한쪽 모델이 다른 쪽 자리를 다 채우지 않게
const chartSlots = new Map<string, string>();
export const tableSlots = new Map<string, string>();

/** shortcut: 색이 다 나가면 회색 — 일곱 모델을 넘게 구분해야 하면 색을 늘린다 */
function modelColor(model: string, slots: Map<string, string>): string {
  if (!slots.has(model) && slots.size < COLORS.length) slots.set(model, COLORS[slots.size]);
  return slots.get(model) ?? OTHER_MODEL_COLOR;
}

/** 표가 뜰 때 많이 쓴 모델부터 색을 준다 — 마우스를 올린 순서가 색을 정하지 않게 */
export const reserveTableColors = (models: string[]) => models.forEach((model) => modelColor(model, tableSlots));

/** more: 이 줄이 묶은 모델 수(묶지 않았으면 0) */
export interface ModelPart { model: string; value: number; color: string; more: number }

export const modelPartName = (part: ModelPart) => part.more ? `그 밖 ${part.more}개 모델` : modelDisplayName(part.model);

/** 한 칸의 모델별 몫 — 큰 것부터. limit 을 넘는 나머지는 한 줄로 묶되, 음수(환불)는 묶지 않고 따로 둔다. */
export function modelParts(rows: { model: string; value: number }[], slots = chartSlots, limit = 7): ModelPart[] {
  const parts = rows.filter((row) => row.value).sort((a, b) => b.value - a.value)
    .map(({ model, value }) => ({ model, value, color: modelColor(model, slots), more: 0 }));
  const used = parts.filter((part) => part.value > 0), refunds = parts.filter((part) => part.value < 0);
  if (used.length <= limit) return parts;
  const rest = used.slice(limit - 1);
  return [...used.slice(0, limit - 1), { model: "", value: rest.reduce((sum, part) => sum + part.value, 0), color: OTHER_MODEL_COLOR, more: rest.length }, ...refunds];
}
