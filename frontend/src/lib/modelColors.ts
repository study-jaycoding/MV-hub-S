// 사용량 그래프의 모델 색 — 먼저 나온 모델부터 하나씩 받아, 기간·필터를 바꿔도 같은 모델은 같은 색이다.
const COLORS = ["#ff7a0a", "#00c4a0", "#4d8dff", "#e0559a", "#f0c04a", "#c3a6ff", "#a8704a"];
export const OTHER_MODEL_COLOR = "#8b909c";

const slots = new Map<string, string>();

/** shortcut: 색이 다 나가면 회색 — 일곱 모델을 넘게 구분해야 하면 색을 늘린다 */
export function modelColor(name: string): string {
  if (!slots.has(name) && slots.size < COLORS.length) slots.set(name, COLORS[slots.size]);
  return slots.get(name) ?? OTHER_MODEL_COLOR;
}

export interface ModelPart { name: string; value: number; color: string }

/** 그래프 한 칸의 모델별 몫 — 이름이 같은 모델은 합치고 큰 것부터, limit 을 넘는 나머지는 한 줄로 묶는다. */
export function modelParts(rows: { name: string; value: number }[], limit = 7): ModelPart[] {
  const sums = new Map<string, number>();
  for (const { name, value } of rows) sums.set(name, (sums.get(name) ?? 0) + value);
  const parts = [...sums].filter(([, value]) => value).sort((a, b) => b[1] - a[1])
    .map(([name, value]) => ({ name, value, color: modelColor(name) }));
  if (parts.length <= limit) return parts;
  const rest = parts.slice(limit - 1);
  return [...parts.slice(0, limit - 1), { name: `그 밖 ${rest.length}개 모델`, value: rest.reduce((sum, part) => sum + part.value, 0), color: OTHER_MODEL_COLOR }];
}
