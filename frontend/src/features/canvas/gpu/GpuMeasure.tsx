// GPU 보기 모드의 숨은 측정 칸 — DOM 카드가 없는 동안, 크기가 내용에 맞춰 정해지는 카드(레퍼런스 높이·제목 폭/높이)를 화면 밖에 읽기 형태로
//  붙여 지금 측정(SceneBoard 의 offsetWidth/offsetHeight)과 같은 읽기로 잰다(docs/status/캔버스_GPU판설계_2026-11-11.md 계약 size).
//  SceneBoard 는 잴 카드 전부를 주고, 여기서 프레임마다 최대 4장씩 붙여 잰다(다음 묶음은 다음 프레임 — 이 칸만 다시 그린다).
//  결과는 모아서(묶음 8개마다·다 재면) 넘긴다 — 묶음마다 넘기면 SceneBoard 전체 다시 그리기·그릴 모델 재계산이 프레임마다 돌았다(11-11 리뷰).
//  SceneBoard 가 최신 요청(씬·카드·측정 지문)인지 보고 반영한다. 속은 카드 컴포넌트의 mode:"read" 갈래라 저장 콜백(requestFit 등)이 없다.
import { useLayoutEffect, useRef, useState } from "react";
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
  renderMeasurement?: (onResult: (result: BoardMeasurement) => void) => ReactNode;
  /** 종류별 실제 배치 결과(예: 표의 행 높이). 순수 그리기 등록부에는 DOM 을 넘기지 않는다. */
  readExtra?: (element: HTMLDivElement) => BoardMeasurement["extra"];
}

export interface GpuMeasureResult extends BoardMeasurement { id: string; sig: string }

export function GpuMeasure({ sceneId, items, onMeasured }: { sceneId: string; items: readonly GpuMeasureItem[]; onMeasured: (sceneId: string, results: GpuMeasureResult[]) => void }) {
  const els = useRef(new Map<string, HTMLDivElement>());
  const done = useRef(onMeasured);
  done.current = onMeasured;
  // 선택처럼 목록 객체만 바뀌면 진행을 유지한다. 씬·id·지문이 바뀔 때만 남은 목록부터 잰다.
  const listKey = JSON.stringify([sceneId, items.map(it => [it.id, it.sig])]);
  const [pos, setPos] = useState({ key: listKey, cursor: 0 });
  const cursor = pos.key === listKey ? pos.cursor : 0;
  const pending = items.slice(cursor, cursor + GPU_MEASURE_BATCH);
  const customAt = pending.findIndex(it => it.renderMeasurement);
  const batch = customAt < 0 ? pending : pending.slice(0, Math.max(1, customAt));
  const acc = useRef({ sceneId, results: [] as GpuMeasureResult[] });
  if (acc.current.sceneId !== sceneId) acc.current = { sceneId, results: [] };
  const measured = useRef({ sceneId, values: new Map<string, BoardMeasurement>() });
  if (measured.current.sceneId !== sceneId) measured.current = { sceneId, values: new Map() };
  const keyOf = (it: GpuMeasureItem) => JSON.stringify([it.id, it.sig]);
  const activeKeys = new Set(items.map(keyOf));
  for (const key of measured.current.values.keys()) if (!activeKeys.has(key)) measured.current.values.delete(key);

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
    // 다음 묶음·넘기기는 다음 프레임에 — layout 단계에서 바로 이어 가면 칠하기 전에 연쇄해 '프레임당 4장'을 못 지키고
    //  수백 장이면 React 최대 갱신 깊이에 닿았다(11-11 리뷰). 씬·목록이 바뀌거나 내려가면 취소.
    let raf = 0;
    const finish = () => {
      if (batch.some(it => it.renderMeasurement && !measured.current.values.has(keyOf(it)))) { raf = requestAnimationFrame(finish); return; }
      for (const it of batch) {
        const result = measured.current.values.get(keyOf(it));
        if (result && !acc.current.results.some(r => r.id === it.id && r.sig === it.sig)) acc.current.results.push({ id: it.id, sig: it.sig, ...result });
      }
      const a = acc.current;
      if ((last || a.results.length >= GPU_MEASURE_BATCH * FLUSH_BATCHES) && a.results.length) {
        const out = a.results.filter(r => activeKeys.has(JSON.stringify([r.id, r.sig])));
        a.results = [];
        done.current(sceneId, out);
      }
      if (!last) setPos({ key: listKey, cursor: next });
    };
    raf = requestAnimationFrame(finish);
    return () => cancelAnimationFrame(raf);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sceneId, listKey, cursor]);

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
            if (measured.current.sceneId === sceneId) measured.current.values.set(keyOf(it), result);
          }) : it.node}
        </div>
      ))}
    </div>
  );
}
