// GPU 보기 모드의 숨은 측정 칸 — DOM 카드가 없는 동안, 크기가 내용에 맞춰 정해지는 카드(레퍼런스 높이·제목 폭/높이)를 화면 밖에 읽기 형태로
//  붙여 지금 측정(SceneBoard 의 offsetWidth/offsetHeight)과 같은 읽기로 잰다(docs/status/캔버스_GPU판설계_2026-11-11.md 계약 size).
//  옛 보기 판은 프레임마다 4장, 하나의 판은 한 장씩 배치하며 4ms 예산 안에서 이어 간다(이 칸만 다시 그린다).
//  결과는 모아서(묶음 8개마다·다 재면) 넘긴다 — 묶음마다 넘기면 SceneBoard 전체 다시 그리기·그릴 모델 재계산이 프레임마다 돌았다(11-11 리뷰).
//  SceneBoard 가 최신 요청(씬·카드·측정 지문)인지 보고 반영한다. 속은 카드 컴포넌트의 mode:"read" 갈래라 저장 콜백(requestFit 등)이 없다.
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { CSSProperties, ReactNode } from "react";
import type { BoardMeasurement } from "../../../lib/boardDraw/types";

export const GPU_MEASURE_BATCH = 4;
const FLUSH_BATCHES = 8;

export interface GpuMeasureItem {
  id: string;
  /** 측정 지문 — 이 값으로 잰 결과인지 SceneBoard 가 다시 확인한다 */
  sig: string;
  /** .scene-card 뒤 종류 클래스 */
  className: string;
  /** 고정 폭(레퍼런스) — 없으면 내용에 맞춘다(제목) */
  width?: number;
  style?: CSSProperties;
  node: ReactNode;
  /** 큰 표는 한 행씩 같은 노드를 재사용하고 다 잰 뒤 한 번 돌려준다. */
  renderMeasurement?: (onResult: (result: BoardMeasurement) => void, schedule?: (job: () => void) => () => void) => ReactNode;
  /** 종류별 실제 배치 결과(예: 표의 행 높이). 순수 그리기 등록부에는 DOM 을 넘기지 않는다. */
  readExtra?: (element: HTMLDivElement) => BoardMeasurement["extra"];
}

export interface GpuMeasureResult extends BoardMeasurement { id: string; sig: string }

export function GpuMeasure({ sceneId, items, onMeasured, unified = false, flushMeasurement }: { sceneId: string; items: readonly GpuMeasureItem[]; unified?: boolean; flushMeasurement: (job: () => void) => void;
  onMeasured: (sceneId: string, results: GpuMeasureResult[], complete?: boolean) => void }) {
  const els = useRef(new Map<string, HTMLDivElement>());
  const done = useRef(onMeasured);
  done.current = onMeasured;
  // 선택처럼 목록 객체만 바뀌면 진행을 유지한다. 씬·id·지문이 바뀔 때만 남은 목록부터 잰다.
  const listKey = useMemo(() => JSON.stringify([sceneId, items.map(it => [it.id, it.sig])]), [sceneId, items]);
  // 한 카드/행의 배치·읽기는 쪼갤 수 없다. 그 단위 사이에서 4ms마다 양보하고 시간 정밀도가 낮아도 64단위에서 멈춘다.
  const clock = useMemo(() => {
    let raf = 0, running = false;
    const jobs = new Set<() => void>();
    const kick = () => { if (!raf && !running) raf = requestAnimationFrame(run); };
    function run() {
      raf = 0; running = true;
      const deadline = performance.now() + 4;
      let units = 0;
      try {
        while (jobs.size && units++ < 64 && performance.now() < deadline) {
          const job = jobs.values().next().value!; jobs.delete(job);
          flushMeasurement(job);
        }
      } finally { running = false; if (jobs.size) kick(); }
    }
    const schedule = (job: () => void) => { jobs.add(job); kick(); return () => { jobs.delete(job); }; };
    return { schedule, clear: () => { cancelAnimationFrame(raf); raf = 0; jobs.clear(); } };
  }, [sceneId, unified, flushMeasurement]);
  useEffect(() => () => clock.clear(), [clock]);
  const ready = useRef<(() => void) | null>(null);
  const [pos, setPos] = useState({ key: listKey, cursor: 0 });
  const cursor = pos.key === listKey ? pos.cursor : 0;
  const pending = items.slice(cursor, cursor + (unified ? 1 : GPU_MEASURE_BATCH));
  const customAt = pending.findIndex(it => it.renderMeasurement);
  const batch = customAt < 0 ? pending : pending.slice(0, Math.max(1, customAt));
  const acc = useRef({ sceneId, results: [] as GpuMeasureResult[] });
  if (acc.current.sceneId !== sceneId) acc.current = { sceneId, results: [] };
  const measured = useRef({ sceneId, values: new Map<string, BoardMeasurement>() });
  if (measured.current.sceneId !== sceneId) measured.current = { sceneId, values: new Map() };
  const keyOf = (it: GpuMeasureItem) => JSON.stringify([it.id, it.sig]);
  const activeKeys = useMemo(() => new Set(items.map(it => JSON.stringify([it.id, it.sig]))), [items]);
  useLayoutEffect(() => {
    for (const key of measured.current.values.keys()) if (!activeKeys.has(key)) measured.current.values.delete(key);
  }, [activeKeys]);

  useLayoutEffect(() => {
    if (!batch.length) return;
    for (const it of batch) {
      const el = els.current.get(it.id);
      // 높이 0 도 넘긴다 — 안 넘기면 그 카드가 계속 다시 골라져 뒤 카드를 영영 못 쟀다(SceneBoard 가 0 은 크기로 안 쓴다)
      if (el && !it.renderMeasurement && !measured.current.values.has(keyOf(it))) measured.current.values.set(keyOf(it), { w: el.offsetWidth, h: el.offsetHeight,
        ...(it.readExtra ? { extra: it.readExtra(el) } : {}) });
    }
    const next = cursor + batch.length;
    const last = next >= items.length;
    // 옛 판은 다음 프레임, 하나의 판은 rAF 예산 루프에서만 이어 간다. layout effect 안에서 flushSync를 호출하지 않는다.
    let raf = 0, cancel: (() => void) | undefined;
    const finish = () => {
      if (batch.some(it => it.renderMeasurement && !measured.current.values.has(keyOf(it)))) {
        if (!unified) raf = requestAnimationFrame(finish);
        return;
      }
      for (const it of batch) {
        const result = measured.current.values.get(keyOf(it));
        if (result && !acc.current.results.some(r => r.id === it.id && r.sig === it.sig)) acc.current.results.push({ id: it.id, sig: it.sig, ...result });
      }
      const a = acc.current;
      if ((last || a.results.length >= GPU_MEASURE_BATCH * FLUSH_BATCHES) && a.results.length) {
        const out = a.results.filter(r => activeKeys.has(JSON.stringify([r.id, r.sig])));
        a.results = [];
        if (unified) done.current(sceneId, out, last);
        else done.current(sceneId, out);
      }
      if (!last) setPos({ key: listKey, cursor: next });
    };
    const enqueue = () => { cancel = clock.schedule(finish); };
    if (unified) { ready.current = enqueue; enqueue(); }
    else raf = requestAnimationFrame(finish);
    return () => { cancelAnimationFrame(raf); cancel?.(); if (ready.current === enqueue) ready.current = null; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sceneId, listKey, cursor, unified, clock]);

  if (!batch.length) return null;
  return (
    <div className="scene-gpu-measure" aria-hidden="true">
      {batch.map((it) => (
        <div
          key={JSON.stringify([sceneId, it.id, it.sig])}
          ref={(el) => {
            if (el) els.current.set(it.id, el);
            else els.current.delete(it.id);
          }}
          className={"scene-card " + it.className}
          style={it.style || it.width ? { ...it.style, ...(it.width ? { width: it.width } : {}) } : undefined}
        >
          {it.renderMeasurement ? it.renderMeasurement(result => {
            if (measured.current.sceneId === sceneId) {
              measured.current.values.set(keyOf(it), result);
              if (unified) ready.current?.();
            }
          }, unified ? clock.schedule : undefined) : it.node}
        </div>
      ))}
    </div>
  );
}
