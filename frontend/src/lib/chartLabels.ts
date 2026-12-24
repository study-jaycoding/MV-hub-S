// 그래프 위 숫자 — 다른 글자·알약·선과 겹치지 않는 자리에만 적는다. 자리가 없으면 적지 않는다(값은 마우스를 올리면 보인다).

export interface LabelBox { x1: number; y1: number; x2: number; y2: number }
export interface LabelSpot { x: number; y: number; anchor: "start" | "middle" | "end" }
export interface ChartLabel { key: string; text: string; spots: LabelSpot[]; /** 이 글자만 피하지 않아도 되는 것(자기 막대) */ own?: LabelBox }

const hit = (a: LabelBox, b: LabelBox) => a.x1 < b.x2 && a.x2 > b.x1 && a.y1 < b.y2 && a.y2 > b.y1;

/** 앞에 있는 것부터 자리를 잡는다. line = 지나가면 안 되는 선 위의 점들. */
export function placeLabels<T extends ChartLabel>(labels: T[], { bounds, boxes, line = [], size }: {
  bounds: LabelBox; boxes: LabelBox[]; line?: { x: number; y: number }[]; size: number;
}): (T & { spot: LabelSpot })[] {
  const taken = [...boxes];
  return labels.flatMap((label) => {
    const width = label.text.length * size * 0.6; // 숫자·쉼표 너비 어림
    for (const spot of label.spots) {
      const x1 = spot.x - (spot.anchor === "middle" ? width / 2 : spot.anchor === "end" ? width : 0);
      const box = { x1, y1: spot.y - size * 0.8, x2: x1 + width, y2: spot.y + 2 };
      if (box.x1 < bounds.x1 || box.x2 > bounds.x2 || box.y1 < bounds.y1 || box.y2 > bounds.y2) continue;
      if (taken.some((other) => other !== label.own && hit(box, other))) continue;
      if (line.some((point) => point.x > box.x1 && point.x < box.x2 && point.y > box.y1 && point.y < box.y2)) continue;
      taken.push({ ...box, x1: box.x1 - 2, x2: box.x2 + 2 });
      return [{ ...label, spot }];
    }
    return [];
  });
}

/** 꺾은선을 잘게 나눈 점들 — placeLabels 의 line */
export function sampleLine(points: { x: number; y: number }[]): { x: number; y: number }[] {
  return points.slice(1).flatMap((to, index) => {
    const from = points[index];
    const steps = Math.max(1, Math.ceil(Math.max(Math.abs(to.x - from.x), Math.abs(to.y - from.y)) / 4));
    return Array.from({ length: steps + 1 }, (_, step) => ({ x: from.x + (to.x - from.x) * step / steps, y: from.y + (to.y - from.y) * step / steps }));
  });
}

export interface BalanceRise<P> { from: P; to: P; amount: number }

/** 잔액이 크게 늘어난 구간 — 여러 날 이어 늘면 하나로 묶고, least 보다 작은 증가(환불 등)는 뺀다. */
export function balanceRises<P extends { value: number }>(points: P[], least: number): BalanceRise<P>[] {
  const rises: BalanceRise<P>[] = [];
  let from = 0;
  for (let i = 1; i <= points.length; i += 1) {
    if (i < points.length && points[i].value > points[i - 1].value) continue;
    const amount = points[i - 1].value - points[from].value;
    if (amount > 0 && amount >= least) rises.push({ from: points[from], to: points[i - 1], amount });
    from = i;
  }
  return rises;
}
