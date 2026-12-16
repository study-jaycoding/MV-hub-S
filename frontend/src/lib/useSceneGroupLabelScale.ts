import type { MovePreviewSource } from "../features/canvas/api";
import { useLayoutEffect, useRef, type RefObject } from "react";
import type { SceneCamera } from "./sceneViewport";

type CameraSource = { subscribe: (listener: (ms: number) => void) => () => void; getSnapshot: () => SceneCamera };
/** 그룹의 세계 좌표 상자(펼침 = 틀, 접힘 = 막대) — 틀은 이 상자에, 이름표는 왼쪽 위(x·y)에 놓인다(SceneBoard groupViews) */
export type GroupLabelBox = { x: number; y: number; w: number; h: number };

/** 이름표 화면 배율 — 줌을 따라 커지고 작아지되 0.75~1.5 로 묶는다(그 사이는 캔버스와 같이 → 선명). Jay 12-01: 늘 같은 크기면 당길 때 작고 흐리고 멀리서 너무 잘 보였다. */
export const groupLabelFactor = (z: number) => Math.min(1.5, Math.max(0.75, z));
/** 멀리서는 흐려지다 사라진다 — 줌 0.4 이상 다 보임, 0.25 이하 안 보임 */
export const groupLabelOpacity = (z: number) => Math.min(1, Math.max(0, (z - 0.25) / 0.15));

/** 이름표와 테두리 적중 띠를 역배율로 보정하고, 맞춤 전환 동안 실제 배율을 따른다.
 *  화면(사방 반 화면 여유) 안의 것만 쓴다 — 휠마다 이름표 전부를 쓰면 2,000장·CPU 4배에서 휠 한 칸이 GPU 판 느림 문턱을 넘겼다(12-02 실측).
 *  범위 밖 것은 옛 값으로 두고, 팬·보드 크기·다시 그리기로 범위에 들어오는 그 알림 안에서 맞춘다.
 *  whole = 렌더·카메라 알림 없이 캔버스 층이 밀리는 동안(보드 전부 끌기) — 범위를 따지지 않고 전부 맞춘다.
 *  boxes·editingId = 렌더가 이미 아는 그룹 상자·이름 편집 중 그룹 — 알림마다 이름표에서 DOM 을 읽지 않는다(querySelector·스타일 읽기가
 *  화면 맞춤 배율의 이름표 160개에서 휠 한 칸에 실제 CPU 2~4ms였다 — 12-02 프로파일). 쓴 값은 원소별로 기억해 그것과 견준다. */
export function useSceneGroupLabelScale(canvasRef: RefObject<HTMLDivElement>, cameraSource: CameraSource, enabled = true, whole = false,
  boxes?: ReadonlyMap<string, GroupLabelBox>, editingId: string | null = null, preview?: MovePreviewSource<ReadonlyMap<string, GroupLabelBox>>) {
  const previewRef = useRef(preview); previewRef.current = preview;
  const labels = useRef(new Map<string, HTMLDivElement>());
  const frames = useRef(new Map<string, HTMLDivElement>());
  const placeRef = useRef<(force?: boolean) => void>(() => {});
  const wholeRef = useRef(whole), boxesRef = useRef(boxes), editingRef = useRef(editingId);
  useLayoutEffect(() => {
    if (!enabled) return;
    let frame = 0, until = 0, last = "";
    // 보드 크기는 ResizeObserver 로만 받는다 — 휠마다 clientWidth 를 읽으면 방금 쓴 변형 때문에 강제 배치가 돈다. 모르면(0) 전부 쓴다(옛 동작).
    let boardW = 0, boardH = 0;
    // 원소마다 마지막으로 쓴 값 — 스타일을 다시 읽지 않고 이것과 견준다. reach = 마지막으로 쓴 이름표 키(아래로)·틀 띠 반폭(세계 px):
    //  범위 판정은 지금 값과 이 값 중 큰 쪽으로 해 옛 크기로 남은 것이 화면에 걸치지 않게 한다. 처음 보는 원소만 인라인 값을 한 번 읽는다.
    type Applied = { transform: string; opacity: string; visibility: string; band: string; reach: number };
    const applied = new WeakMap<HTMLElement, Applied>();
    const appliedOf = (element: HTMLElement): Applied => {
      let record = applied.get(element);
      if (!record) {
        record = { transform: element.style.transform, opacity: element.style.opacity, visibility: element.style.visibility,
          band: element.style.getPropertyValue("--scene-group-edge-half"), reach: 0 };
        applied.set(element, record);
      }
      return record;
    };
    const place = (force = false) => {
      let { x, y, z } = cameraSource.getSnapshot();
      if (until > performance.now() && canvasRef.current) {
        const values = getComputedStyle(canvasRef.current).transform.match(/^matrix\(([^)]+)\)$/)?.[1].split(",").map(Number);
        if (values?.length === 6 && values.every(Number.isFinite)) [z, x, y] = [values[0], values[4], values[5]];
      }
      if (!(z > 0)) return;
      const key = `${x},${y},${z},${boardW},${boardH}`;
      if (!force && key === last) return;
      last = key;
      // 보이는 세계 범위 + 사방 반 화면(캔버스 층은 transform-origin 0 0 — 화면 = 세계·z + 팬)
      const known = !wholeRef.current && boardW > 0 && boardH > 0;
      const mx = boardW / 2 / z, my = boardH / 2 / z;
      const left = -x / z - mx, top = -y / z - my, right = (boardW - x) / z + mx, bottom = (boardH - y) / z + my;
      // 이름표는 틀 왼쪽 위 모서리 안쪽에 붙는다(Jay 12-11 — 전엔 28px 위로 띄워 틀 바깥) · down = 이름표 높이 24px 의 세계 키
      const f = groupLabelFactor(z), opacity = groupLabelOpacity(z), down = 24 * f / z;
      const transform = `scale(${f / z})`;
      const rounded = Math.round(opacity * 100) / 100;
      const boxOf = previewRef.current?.getSnapshot() ?? boxesRef.current;
      for (const [id, label] of labels.current) {
        // 이름 편집 중인 이름표는 늘 맞추고 멀리서도 다 보인다 — 숨기면 입력칸까지 사라졌다(Codex 리뷰). 편집이 끝나면 다음 그리기의 place(true) 가 다시 맞춘다.
        const editing = id === editingRef.current;
        const record = appliedOf(label);
        // 이름표는 그룹 왼쪽 위에서 오른쪽·아래로 뻗는다 — 폭 상한이 없어(scene.css) 왼쪽으로는 빼지 않는다. 상자를 모르면 쓴다.
        const box = boxOf?.get(id);
        if (known && box && !editing && (box.x > right || box.y > bottom || box.y + Math.max(down, record.reach) < top)) continue;
        const hidden = !editing && rounded <= 0 ? "hidden" : "";
        // 안 보이는 이름표(반올림 0)엔 변형을 쓰지 않는다 — 다시 보이는 배율이 되면 그 알림에서 맞춘다
        if (!hidden && record.transform !== transform) { label.style.transform = transform; record.transform = transform; record.reach = down; }
        const alpha = editing || rounded >= 1 ? "" : String(rounded);
        if (record.opacity !== alpha) { label.style.opacity = alpha; record.opacity = alpha; }
        if (record.visibility !== hidden) { label.style.visibility = hidden; record.visibility = hidden; } // 안 보이면(반올림 0) 누를 수도 없다
      }
      const band = 12 / z, edgeHalf = `${band}px`;
      for (const [id, group] of frames.current) {
        const record = appliedOf(group);
        const box = boxOf?.get(id);
        const pad = Math.max(band, record.reach);
        if (known && box && (box.x - pad > right || box.x + box.w + pad < left || box.y - pad > bottom || box.y + box.h + pad < top)) continue;
        if (record.band !== edgeHalf) { group.style.setProperty("--scene-group-edge-half", edgeHalf); record.band = edgeHalf; record.reach = band; }
      }
    };
    const tick = () => {
      frame = 0; place();
      if (performance.now() < until) frame = requestAnimationFrame(tick);
    };
    const off = cameraSource.subscribe(ms => {
      cancelAnimationFrame(frame); frame = 0;
      until = ms > 0 ? performance.now() + ms : 0;
      place();
      if (ms > 0) frame = requestAnimationFrame(tick);
    });
    const board = canvasRef.current?.parentElement;
    const observer = board && typeof ResizeObserver === "function" ? new ResizeObserver(entries => {
      // 정상 알림은 contentRect 를 쓴다. 인자 없이 부르는 시험 모형(sceneMemo·sceneTable)만 clientWidth/clientHeight 로 대신한다(Codex 리뷰 낮음)
      const size = entries?.[entries.length - 1]?.contentRect;
      boardW = size ? size.width : board.clientWidth; boardH = size ? size.height : board.clientHeight;
      place();
    }) : null;
    if (board) observer?.observe(board);
    placeRef.current = place; place(true);
    return () => { off(); observer?.disconnect(); cancelAnimationFrame(frame); placeRef.current = () => {}; };
  }, [canvasRef, cameraSource, enabled]);
  useLayoutEffect(() => { wholeRef.current = whole; boxesRef.current = boxes; editingRef.current = editingId; placeRef.current(true); });
  useLayoutEffect(() => preview?.subscribe(() => placeRef.current(true)), [preview]);
  return { labels, frames };
}
