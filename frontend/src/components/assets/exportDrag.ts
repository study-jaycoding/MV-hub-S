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
import { isKtResult, saveKtResult } from "../../lib/ktResult";

let nativeDragPending = false;
// 서버 NativeDragIn.paths 상한과 같게 — 끌기 한 번이라 나눠 보낼 수 없다(넘으면 서버가 422 원문을 돌려줬다).
const NATIVE_DRAG_MAX_FILES = 100;
// The server location lease lasts 15s. Recreate an idle handle before that deadline.
const NATIVE_DRAG_HANDLE_MAX_AGE_MS = 10_000;
const NATIVE_DRAG_KEEP_ALIVE_MS = 5_000;

export function nativeDragBrowserSupported(): boolean {
  return ["localhost", "127.0.0.1", "[::1]"].includes(location.hostname) &&
    /Windows/.test(navigator.userAgent) && /(?:Chrome|Chromium|Edg)\//.test(navigator.userAgent);
}

/** Resolve originals before Windows drag; library clicks only check cached files. */
export function prepareNativeGenerationDrag(generationIds: string[], onPrepared?: (files: number) => void,
  options?: Pick<NativeGenerationDragOptions, "cacheOnly" | "grabbedId" | "generationAssets" | "assets" | "urls" | "orderedItems"> & { ktPaths?: string[] }) {
  // 목록마다 서버 상한(100)만 미리 본다 — 합친 파일 수는 중복을 뺀 뒤 서버가 센다(넘으면 422 → overLimit)
  const tooMany = [generationIds, options?.generationAssets, options?.assets, options?.urls]
    .some(list => (list?.length ?? 0) > NATIVE_DRAG_MAX_FILES);
  const inputs = { generationAssets: options?.generationAssets, assets: options?.assets, urls: options?.urls, orderedItems: options?.orderedItems };
  // 아직 KT 에만 있는 결과 — Windows 끌기는 시작할 때 파일이 있어야 해서 먼저 저장한다(Jay 12-24)
  let ktPaths = [...new Set([...(options?.ktPaths ?? []), ...(options?.generationAssets ?? []).map(pick => pick.file_path)].filter(isKtResult))];
  let dragId = crypto.randomUUID();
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
  let downloading = false;
  let registeredAt: number | null = null;
  let preparation: Promise<void> | null = null;
  let keepAliveFirstTimer: number | null = null;
  let keepAliveTimer: number | null = null;
  const stopKeepingAlive = () => {
    if (keepAliveFirstTimer !== null) window.clearTimeout(keepAliveFirstTimer);
    keepAliveFirstTimer = null;
    if (keepAliveTimer !== null) window.clearInterval(keepAliveTimer);
    keepAliveTimer = null;
  };
  const cancel = () => {
    if (disposed) return;
    disposed = true; stopKeepingAlive(); controller.abort(); dragController?.abort(); cleanup();
    if (!tooMany && account === getAccountNamespace() && !getApiPause()) {
      // A distinct signal fences even an already completed prepare; never open OLE.
      void request(true, true, new AbortController().signal, true).catch(() => {});
    }
  };
  const accountChanged = () => { if (account !== getAccountNamespace()) cancel(); };
  const unsubscribe = subscribeApiPause(() => { if (getApiPause()) cancel(); });
  const cleanup = () => {
    unsubscribe();
    window.removeEventListener(APP_EVENTS.accountUpdated, accountChanged);
    window.removeEventListener("storage", accountChanged);
  };
  window.addEventListener(APP_EVENTS.accountUpdated, accountChanged);
  window.addEventListener("storage", accountChanged);
  const request = (prepare: boolean, cacheOnly = false, signal = controller.signal, discardPrepared = false) =>
    api.nativeGenerationDrag(generationIds, prepare, Date.now(), signal,
      { ...(options ? { grabbedId: options.grabbedId, ...inputs } : {}), cacheOnly, dragId,
        ...(discardPrepared ? { discardPrepared: true, cacheOnly: true } : {}) });
  const prepare = (cacheOnly: boolean, notifyUnchanged = true) => {
    if (tooMany) return;
    const signal = controller.signal, id = dragId;
    // Use request time conservatively: a slow response must not extend the server lease.
    registeredAt = Date.now();
    if (!cacheOnly) downloading = true;
    preparing = true;
    const pending = request(!cacheOnly, cacheOnly)
      .then(result => { if (!signal.aborted && id === dragId) {
        const changed = result.files !== prepared?.files;
        prepared = result;
        if (notifyUnchanged || changed) onPrepared?.(result.files ?? 0);
      } })
      .catch(error => { if (!signal.aborted && id === dragId) { failed = true; overLimit = error instanceof HttpError && error.status === 422; } })
      .finally(() => {
        if (!cacheOnly) downloading = false;
        if (preparation === pending) preparing = false;
      });
    preparation = pending;
  };
  prepare(!!options?.cacheOnly);
  /** KT 결과를 저장하고 끌 주소를 저장된 파일로 바꾼다. 그 사이 놓으면 기다리지 않고 알린 뒤 false(저장은 이어진다). */
  const saveKtFirst = async () => {
    let stop!: () => void;
    let stopped = false;
    const ended = new Promise<null>(resolve => { stop = () => { stopped = true; resolve(null); }; });
    // 창 밖에서 놓으면 놓았다는 신호가 안 온다 — 새로 누르거나, 안 누른 채 움직이거나, 창을 떠나도 이 끌기는 끝난 것이다
    const release = (event: Event) => {
      if (event instanceof KeyboardEvent ? event.key === "Escape" : event.type !== "mousemove" || !(event as MouseEvent).buttons) stop();
    };
    const events = ["mouseup", "pointerup", "mousedown", "pointerdown", "mousemove", "blur", "keydown"];
    for (const name of events) window.addEventListener(name, release, true);
    controller.signal.addEventListener("abort", stop);
    try {
      const saves = await Promise.race([ended, Promise.all(ktPaths.map(async path => [path, await saveKtResult(path)] as const))]);
      if (controller.signal.aborted) return false;
      if (!saves) { flashMsg(t("KT 결과를 저장하는 중입니다. 저장되면 다시 끌어 주세요.")); return false; }
      const files = new Map(saves);
      const saved = <T extends { file_path?: string }>(item: T) => ({ ...item, file_path: files.get(item.file_path ?? "") ?? item.file_path });
      inputs.generationAssets = inputs.generationAssets?.map(saved);
      inputs.orderedItems = inputs.orderedItems?.map(item => item.kind === "generation" ? saved(item) : item);
      // 새 번호로 저장된 자리만 다시 확인한다 — 함께 끄는 다른 파일을 받던 중이면 그대로 둔다
      dragId = crypto.randomUUID(); prepared = null; failed = false;
      prepare(true, false);
      await Promise.race([ended, preparation]);
      // 확인 전에 놓았거나 자리를 확인하지 못했으면 시작하지 않는다 — 다음 끌기가 새 번호로 다시 확인한다
      if (stopped || status() !== "ready") {
        if (!controller.signal.aborted) flashMsg(t("KT 결과를 저장했습니다. 다시 끌어 주세요."));
        return false;
      }
      ktPaths = [];
      return true;
    } catch (error) {
      if (!controller.signal.aborted) flashMsg(error instanceof Error ? error.message : String(error));
      return false;
    } finally {
      for (const name of events) window.removeEventListener(name, release, true);
      controller.signal.removeEventListener("abort", stop);
    }
  };
  const status = () => tooMany || overLimit ? "overLimit"
    : failed ? "failed" : prepared ? prepared.ready ? "ready" : "unavailable" : "preparing";
  return {
    cancel,
    /** Keep a held canvas move's id registered; never download or delay start. */
    keepAlive() {
      stopKeepingAlive();
      const refresh = () => {
        if (disposed || finished) { stopKeepingAlive(); return; }
        // The server pins active downloads. Do not replace their pending promise.
        const age = registeredAt === null ? 0 : Date.now() - registeredAt;
        if (!downloading && !preparing && (age < 0 || age >= NATIVE_DRAG_KEEP_ALIVE_MS)) prepare(true, false);
      };
      if (!disposed && !finished) {
        const age = registeredAt === null ? 0 : Date.now() - registeredAt;
        // A quick repeat drag should not compete with an immediate cache probe.
        const delay = age < 0 ? 0 : Math.max(0, NATIVE_DRAG_HANDLE_MAX_AGE_MS - age);
        keepAliveFirstTimer = window.setTimeout(() => {
          keepAliveFirstTimer = null;
          refresh();
          if (!disposed && !finished) keepAliveTimer = window.setInterval(refresh, NATIVE_DRAG_KEEP_ALIVE_MS);
        }, delay);
      }
      return stopKeepingAlive;
    },
    cancelCheck() { if (!receiving && !prepared) cancel(); },
    prepare() {
      if (disposed || receiving || prepared?.ready) return;
      receiving = true;
      controller.abort(); controller = new AbortController(); prepared = null; failed = false; overLimit = false;
      dragId = crypto.randomUUID(); // Abort/late completion of the cache probe cannot poison this prepare.
      prepare(false);
    },
    get status() { return status(); },
    get cancelled() {
      if (controller.signal.aborted) return true;
      if (downloading || finished || registeredAt === null) return false;
      const age = Date.now() - registeredAt;
      return age < 0 || age >= NATIVE_DRAG_HANDLE_MAX_AGE_MS;
    },
    get files() { return prepared?.files; },
    async start() {
      if (finished) return;
      stopKeepingAlive();
      finished = true;
      let requested = false;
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
        try {
          if (ktPaths.length && !await saveKtFirst()) return;
          dragController = new AbortController();
          const signal = dragController.signal;
          const result = await runLocalNativeDrag(signal, () => {
            requested = true;
            return request(false, false, signal);
          });
          if (!signal.aborted) notifyDragResult(result);
        } finally { nativeDragPending = false; }
      } catch (error) {
        if (!controller.signal.aborted) flashMsg(String(error));
      } finally {
        dragController = null;
        // A native drag never owns the in-progress download; selection cleanup does.
        if (!disposed && (preparing || prepared?.ready)) {
          finished = false;
          if (requested) {
            dragId = crypto.randomUUID();
            const nextId = dragId;
            const refresh = () => {
              if (!disposed && !controller.signal.aborted && dragId === nextId) prepare(true, false);
            };
            // Preserve a running download. Its late completion cannot publish
            // under the consumed id; register its locations once it finishes.
            if (preparing && preparation) void preparation.then(refresh);
            else refresh();
          }
        }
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
    flashMsg(t("한 번에 {max}장까지 끌어낼 수 있습니다(지금 {n}장). 나눠서 끌어주세요.")
      .replace("{max}", String(NATIVE_DRAG_MAX_FILES)).replace("{n}", String(items.length)));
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
      if (!controller.signal.aborted) notifyDragResult(result, true);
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

function notifyDragResult(result: { reason?: string; missing?: number; files?: number; total?: number; message?: string }, localAssets = false) {
  if (result.message) flashMsg(result.message);
  else if (result.reason === "not_ready") flashMsg("끌기 도우미가 준비 중이에요 — 잠시 뒤 다시 끌어 주세요.");
  else if (result.reason === "expired") flashMsg("끌기 시작 시간이 지나 취소했어요 — 다시 끌어 주세요.");
  else if (result.reason === "unavailable") flashMsg("이 PC에 꺼낼 수 있는 원본이 없습니다.");
  else if (result.missing) {
    const files = result.files ?? 0, total = result.total ?? files + result.missing;
    flashMsg(t(localAssets
      ? "폴더용 파일은 {files}/{total}개 준비됐어요. 나머지 {missing}개는 Hub에서 원본 파일을 찾지 못했어요."
      : "폴더용 파일은 {files}/{total}개 준비됐어요. 보드·Hub는 파일이 준비되지 않은 항목도 받아 원본을 가져옵니다.")
      .replace("{files}", String(files)).replace("{total}", String(total)).replace("{missing}", String(result.missing)));
  }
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
