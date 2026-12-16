// 차가운 첫 누름만 이어 준다. pointerdown 은 다시 보내지 않는다(끌기 포인터 번호를 한 번만 기억하게).
export interface UnifiedPress {
  cardId: string;
  generation: number;
  button: number;
  pointerId: number;
  target: HTMLElement | null;
  route: "native" | "forwarded" | "geometry" | null;
  gpuBody?: boolean;
  pendingGpuBody?: boolean;
  retainBody?: boolean;
  delivered: boolean;
  x: number;
  y: number;
  cancelled: boolean;
  clicked: boolean;
}

export interface UnifiedProbe {
  liveCount: number;
  hiddenCount: number;
  native: number;
  forwarded: number;
  geometry: number;
  duplicates: number;
  liveIds: string[];
  gpuBody?: number;
  gpuMoves?: number;
  sceneBuilds?: number;
  sceneUploads?: number;
  lineUploads?: number;
  lineUploadBytes?: number;
  dotUploads?: number;
  dotUploadBytes?: number;
  groupWrites?: number;
  selectedCount?: number;
  selectedGroupCount?: number;
  selectionPreviewWrites?: number;
}

declare global { interface Window { __mvhubUnifiedProbe?: UnifiedProbe; __mvhubUnifiedDiagnostics?: boolean } }

export function claimUnifiedPress(press: UnifiedPress, generation: number, route: NonNullable<UnifiedPress["route"]>, probe?: UnifiedProbe): boolean {
  if (press.generation !== generation || press.cancelled) return false;
  if (press.delivered) { if (probe) probe.duplicates++; return false; }
  press.delivered = true;
  press.route = route;
  if (probe) probe[route]++;
  return true;
}

const marks = new Set<string>();
const measures = new Set<string>();
const limit = 128;

export function clearUnifiedMark(name: string) {
  const key = "mvhub.unified." + name;
  if (marks.delete(key)) performance.clearMarks?.(key);
}
export function clearUnifiedDiagnostics() {
  for (const key of marks) performance.clearMarks?.(key);
  for (const key of measures) performance.clearMeasures?.(key);
  marks.clear();
  measures.clear();
}
export function unifiedMark(name: string) {
  if (window.__mvhubUnifiedDiagnostics !== true || !performance.mark) return;
  clearUnifiedMark(name);
  if (marks.size >= limit) return;
  const key = "mvhub.unified." + name;
  performance.mark(key);
  marks.add(key);
}
export function unifiedMeasure(name: string, start: string) {
  const from = "mvhub.unified." + start, key = "mvhub.unified." + name;
  if (window.__mvhubUnifiedDiagnostics !== true || !marks.has(from) || !performance.measure) return;
  if (performance.getEntriesByName?.(from).length) {
    if (performance.getEntriesByName(key).length >= limit) performance.clearMeasures?.(key);
    performance.measure(key, from);
    measures.add(key);
  }
  clearUnifiedMark(start);
}

export function forwardUnifiedMouse(target: HTMLElement, event: MouseEvent, type = event.type): boolean {
  return target.dispatchEvent(new MouseEvent(type, {
    bubbles: true, cancelable: true, composed: true, view: event.view,
    button: event.button, buttons: event.buttons, clientX: event.clientX, clientY: event.clientY,
    screenX: event.screenX, screenY: event.screenY, detail: event.detail,
    ctrlKey: event.ctrlKey, shiftKey: event.shiftKey, altKey: event.altKey, metaKey: event.metaKey,
  }));
}

/** 합성 mousedown 에는 브라우저의 초점·캐럿 기본 동작이 없다. 글칸만 그 기본 동작을 보충한다. */
export function focusUnifiedTarget(target: HTMLElement, x: number, y: number) {
  const input = target.closest<HTMLElement>('input, textarea, select, button, [contenteditable="true"]');
  if (!input) return;
  input.focus({ preventScroll: true });
  if (input.isContentEditable) {
    const doc = document as Document & { caretRangeFromPoint?: (x: number, y: number) => Range | null };
    const range = doc.caretRangeFromPoint?.(x, y);
    if (range && input.contains(range.startContainer)) {
      const selection = window.getSelection();
      selection?.removeAllRanges(); selection?.addRange(range);
    }
  }
  // input/textarea 의 좌표별 캐럿은 합성 이벤트로 재현할 수 없다. pointerdown 에서 미리 붙여
  // 다음 네이티브 mousedown 의 hit-test 를 우선 쓰고, 이 보충 경로는 관문 0 브라우저 실측 대상이다.
}
