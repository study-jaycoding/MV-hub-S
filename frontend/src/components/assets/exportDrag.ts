// Windows 원본 파일 드래그와 구형 허브의 단건 URL 폴백. ZIP 드래그는 사용하지 않는다.
import { assetFileUrl } from "../../lib/assetUrls";
import { mimeOf } from "../../lib/media";
import { API_PAUSED_MESSAGE, getApiPause, HttpError, subscribeApiPause } from "../../lib/http";
import { flashMsg } from "../../lib/flash";
import { api } from "../../api";
import { loadString, saveString } from "../../lib/storage";
import { STORAGE_KEYS } from "../../lib/storageKeys";
import type { SpotlightAssetDragItem } from "../../lib/spotlightAssetRefs";
import { t } from "../../lib/i18n";
import { getAccountNamespace } from "../../lib/accountScope";
import { APP_EVENTS } from "../../lib/appEvents";
import type { NativeGenerationDragOptions } from "../../lib/assetsApi";
import { runLocalNativeDrag } from "../../lib/mvhubDrop";

let nativeDragPending = false;
// 서버 NativeDragIn.paths 상한과 같게 — 끌기 한 번이라 나눠 보낼 수 없다(넘으면 서버가 422 원문을 돌려줬다).
const NATIVE_DRAG_MAX_FILES = 100;

export function nativeDragBrowserSupported(): boolean {
  return ["localhost", "127.0.0.1", "[::1]"].includes(location.hostname) &&
    /Windows/.test(navigator.userAgent) && /(?:Chrome|Chromium|Edg)\//.test(navigator.userAgent);
}

/** Resolve originals before Windows drag; library clicks only check cached files. */
export function prepareNativeGenerationDrag(generationIds: string[], onPrepared?: (files: number) => void,
  options?: Pick<NativeGenerationDragOptions, "cacheOnly" | "grabbedId" | "generationAssets" | "assets" | "urls" | "orderedItems">) {
  // 목록마다 서버 상한(100)만 미리 본다 — 합친 파일 수는 중복을 뺀 뒤 서버가 센다(넘으면 422 → overLimit)
  const tooMany = [generationIds, options?.generationAssets, options?.assets, options?.urls]
    .some(list => (list?.length ?? 0) > NATIVE_DRAG_MAX_FILES);
  const inputs = { generationAssets: options?.generationAssets, assets: options?.assets, urls: options?.urls, orderedItems: options?.orderedItems };
  let controller = new AbortController();
  let dragController: AbortController | null = null;
  const account = getAccountNamespace();
  let prepared: Awaited<ReturnType<typeof api.nativeGenerationDrag>> | null = null;
  let failed = false;
  let overLimit = false;
  let finished = false;
  let disposed = false;
  let receiving = !options?.cacheOnly;
  let preparing = false;
  const cancel = () => { disposed = true; controller.abort(); dragController?.abort(); cleanup(); };
  const accountChanged = () => { if (account !== getAccountNamespace()) cancel(); };
  const unsubscribe = subscribeApiPause(() => { if (getApiPause()) cancel(); });
  const cleanup = () => {
    unsubscribe();
    window.removeEventListener(APP_EVENTS.accountUpdated, accountChanged);
    window.removeEventListener("storage", accountChanged);
  };
  window.addEventListener(APP_EVENTS.accountUpdated, accountChanged);
  window.addEventListener("storage", accountChanged);
  const request = (prepare: boolean, cacheOnly = false, signal = controller.signal) => options
    ? api.nativeGenerationDrag(generationIds, prepare, Date.now(), signal, { grabbedId: options.grabbedId, cacheOnly, ...inputs })
    : api.nativeGenerationDrag(generationIds, prepare, Date.now(), signal);
  const prepare = (cacheOnly: boolean) => {
    if (tooMany) return;
    const signal = controller.signal;
    preparing = true;
    void request(!cacheOnly, cacheOnly)
      .then(result => { if (!signal.aborted) { prepared = result; onPrepared?.(result.files ?? 0); } })
      .catch(error => { if (!signal.aborted) { failed = true; overLimit = error instanceof HttpError && error.status === 422; } })
      .finally(() => { if (signal === controller.signal) preparing = false; });
  };
  prepare(!!options?.cacheOnly);
  const status = () => tooMany || overLimit ? "overLimit"
    : failed ? "failed" : prepared ? prepared.ready ? "ready" : "unavailable" : "preparing";
  return {
    cancel,
    cancelCheck() { if (!receiving && !prepared) cancel(); },
    prepare() {
      if (disposed || receiving || prepared?.ready) return;
      receiving = true;
      controller.abort(); controller = new AbortController(); prepared = null; failed = false; overLimit = false;
      prepare(false);
    },
    get status() { return status(); },
    get cancelled() { return controller.signal.aborted; },
    get files() { return prepared?.files; },
    async start() {
      if (finished) return;
      finished = true;
      try {
        if (controller.signal.aborted || pausedExport()) return;
        if (nativeDragPending) {
          if (options) flashMsg(t("이미 파일을 끌고 있습니다. 먼저 놓거나 Esc로 취소해주세요."));
          return;
        }
        if (tooMany || overLimit) {
          flashMsg(t("한 번에 100개까지 끌어낼 수 있습니다")); return;
        }
        nativeDragPending = true;
        dragController = new AbortController();
        const signal = dragController.signal;
        try {
          const result = await runLocalNativeDrag(signal, () => request(false, false, signal));
          if (!signal.aborted) notifyDragResult(result);
        } finally { nativeDragPending = false; }
      } catch (error) {
        if (!controller.signal.aborted) flashMsg(String(error));
      } finally {
        dragController = null;
        // A native drag never owns the in-progress download; selection cleanup does.
        if (!disposed && (preparing || prepared?.ready)) finished = false;
        else cancel();
      }
    },
  };
}

export function startNativeAssetDrag(event: React.DragEvent, project: string, items: SpotlightAssetDragItem[]): (() => void) | null {
  event.preventDefault(); // Stop browser DownloadURL/img drag before starting the Windows drag.
  return beginNativeAssetDrag(project, items);
}

/** 브라우저 끌기 없이 원본 끌기를 연다 — 허브가 왼쪽 버튼이 눌려 있는 동안 Windows 끌기를 띄운다(그래프 카드를 판 밖으로 끌 때, 2026-11-27). */
export function beginNativeAssetDrag(project: string, items: SpotlightAssetDragItem[]): (() => void) | null {
  if (pausedExport() || nativeDragPending) return null;
  if (items.length > NATIVE_DRAG_MAX_FILES) {
    flashMsg(`한 번에 ${NATIVE_DRAG_MAX_FILES}장까지 끌어낼 수 있습니다(지금 ${items.length}장). 나눠서 끌어주세요.`);
    return null;
  }
  nativeDragPending = true;
  const payload = JSON.stringify(items);
  try { saveString(STORAGE_KEYS.assetsDrag, payload); } catch { /* native custom MIME remains available */ }
  const controller = new AbortController();
  const cancel = () => controller.abort();
  const unsubscribePause = subscribeApiPause(() => { if (getApiPause()) cancel(); });
  void runLocalNativeDrag(controller.signal, () => api.nativeAssetDrag(project, items.map((item) => item.path), Date.now(), controller.signal))
    .then((result) => {
      if (!controller.signal.aborted) notifyDragResult(result);
    })
    .catch((error) => { if (!controller.signal.aborted) flashMsg(String(error)); })
    .finally(() => {
      nativeDragPending = false;
      unsubscribePause();
      try {
        if (loadString(STORAGE_KEYS.assetsDrag) === payload) saveString(STORAGE_KEYS.assetsDrag, "");
      } catch { /* storage unavailable */ }
    });
  return cancel;
}

function notifyDragResult(result: { reason?: string; missing?: number; message?: string }) {
  if (result.message) flashMsg(result.message);
  else if (result.reason === "not_ready") flashMsg("끌기 도우미가 준비 중이에요 — 잠시 뒤 다시 끌어 주세요.");
  else if (result.reason === "expired") flashMsg("끌기 시작 시간이 지나 취소했어요 — 다시 끌어 주세요.");
  else if (result.reason === "unavailable") flashMsg("이 PC에 꺼낼 수 있는 원본이 없습니다.");
  else if (result.missing) flashMsg(`${result.missing}개는 아직 이 PC에 없어 폴더로는 못 넣어요.`);
}

// 단일 파일(영상·오디오) — OS/탐색기로 내보내기 + URL 을 받는 웹앱용.
//  ※ 이미지 단건은 이 함수를 쓰지 않는다. 크롬 '네이티브 이미지 드래그'(img 가 소스일 때 크롬이
//    로컬 이미지를 직접 실어줌)에 맡겨야 외부 웹앱(클로드 대화창)이 파일로 받는다. 우리가 여기서
//    DownloadURL/html 로 dataTransfer 를 덮어쓰면 그 네이티브 이미지가 깨진다.
// 다른 탭 로그아웃 뒤 멈춘 창 — 끌어 내보내기 주소는 브라우저가 직접 받아 fetch 관문을 지나지 않는다. 주소를 싣지 않는다(Jay 결정 4B, Codex 2차).
function pausedExport(): boolean {
  if (!getApiPause()) return false;
  flashMsg(API_PAUSED_MESSAGE);
  return true;
}

export function setSingleFileDrag(dt: DataTransfer, project: string, path: string, name: string) {
  if (pausedExport()) return;
  const absUrl = location.origin + assetFileUrl(project, path);
  const mime = mimeOf(name);
  dt.effectAllowed = "copy";
  // OS·탐색기·네이티브 앱으로 내보내기(크롬 전용) — 드롭 위치에 원본 파일이 그대로 저장된다.
  dt.setData("DownloadURL", `${mime}:${name}:${absUrl}`);
  // URL 을 받는 웹앱/에디터용 표준 타입(로컬 URL 이라 원격 앱이 못 가져올 수 있음 — 보조).
  dt.setData("text/uri-list", absUrl);
  dt.setData("text/plain", absUrl);
}
