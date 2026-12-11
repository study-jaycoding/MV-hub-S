import type { ComfyWorkflowGraph } from "./comfyWorkflow";

const MINI_GRAPH_NODE_LIMIT = 300; // shortcut: 이보다 크면 '대기' 글자 그대로 — 큰 워크플로 그림이 필요해지면 노드를 묶어 그린다
const MINI = { w: 34, h: 16, outW: 44, outH: 36, gapX: 46, gapY: 8, pad: 4 };
export function comfyMiniGraph(graph: ComfyWorkflowGraph) {
  if (!graph.drawable || !graph.nodes.length || graph.nodes.length > MINI_GRAPH_NODE_LIMIT) return null;
  const ids = graph.nodes.map(node => node.id), known = new Set(ids);
  const links = graph.links.filter(link => link.from !== link.to && known.has(link.from) && known.has(link.to));
  const feeds = new Set(links.map(link => link.from)), fed = new Set(links.map(link => link.to));
  // 칸 = 앞에서 오는 가장 긴 연결 길이(순환이 있어도 노드 수만큼만 돈다)
  const column = new Map(ids.map(id => [id, 0]));
  for (let pass = 0; pass < ids.length; pass++) {
    let changed = false;
    for (const link of links) if (column.get(link.to)! < column.get(link.from)! + 1) { column.set(link.to, column.get(link.from)! + 1); changed = true; }
    if (!changed) break;
  }
  const columns: string[][] = [];
  for (const id of ids) (columns[column.get(id)!] ??= []).push(id);
  const size = (id: string) => fed.has(id) && !feeds.has(id) ? { w: MINI.outW, h: MINI.outH, out: true } : { w: MINI.w, h: MINI.h, out: false };
  const heightOf = (col: string[]) => col.reduce((sum, id) => sum + size(id).h, 0) + MINI.gapY * (col.length - 1);
  const tallest = Math.max(...columns.map(col => col ? heightOf(col) : 0));
  const nodes: { id: string; x: number; y: number; w: number; h: number; out: boolean }[] = [];
  let x = MINI.pad;
  for (const col of columns) {
    if (!col) continue;
    let y = MINI.pad + (tallest - heightOf(col)) / 2; // 칸마다 세로 가운데
    const colW = Math.max(...col.map(id => size(id).w));
    for (const id of col) { const s = size(id); nodes.push({ id, x, y, ...s }); y += s.h + MINI.gapY; }
    x += colW + MINI.gapX;
  }
  const byId = new Map(nodes.map(node => [node.id, node]));
  const paths = links.map(link => {
    const a = byId.get(link.from)!, b = byId.get(link.to)!;
    const x1 = a.x + a.w, y1 = a.y + a.h / 2, x2 = b.x, y2 = b.y + b.h / 2, bend = Math.max(12, Math.abs(x2 - x1) / 2);
    return `M${x1} ${y1}C${x1 + bend} ${y1} ${x2 - bend} ${y2} ${x2} ${y2}`;
  });
  // 출력 노드 오른쪽으로 나가는 짧은 선(시안처럼 '결과가 나감')
  const tails = nodes.filter(node => node.out).map(node => `M${node.x + node.w} ${node.y + node.h / 2}h${MINI.gapX / 3}`);
  const width = x - MINI.gapX + MINI.gapX / 3 + MINI.pad;
  return { viewBox: `0 0 ${width} ${tallest + MINI.pad * 2}`, nodes, links: paths, tails };
}

export const COMFY_C =
  "M30.5 0H54c3 0 5.3 2.4 4.4 5.5l-2.9 10c-.9 3.3-4 5.5-7 5.5H29c-.8 0-1.4.5-1.7 1.3L22.2 40c-.3 1.1.5 2 1.6 2h18.7c2.9 0 4.7 2.2 3.9 5l-2.9 10c-1 3.5-4 6-7.5 6H13c-2.8 0-4.5-2.2-3.8-4.7l1.8-6.6c.3-1.3-.5-2.5-1.5-2.5H4.3c-2.8 0-4.8-2.2-4.1-5.2L7 19.7C8 16.2 11 14 14.5 14h5.9c.7 0 1.3-.5 1.6-1.3l2.2-7.2C25.2 2.2 27.6 0 30.5 0z";
