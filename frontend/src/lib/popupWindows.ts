import { useSyncExternalStore } from "react";
import { jsonFetch } from "./http";
import { flashMsg } from "./flash";
import { t } from "./i18n";
import type { SceneModelCfg } from "./scenes";
import { STORAGE_KEYS } from "./storageKeys";
import { getAccountNamespace } from "./accountScope";
import { APP_EVENTS } from "./appEvents";
import { isNotebookWriteHeld, markSceneWritesHanded, readWorkingBucket, sceneLeaseGeneration, type SceneChanges, type SceneTarget } from "./sceneStore";

export const EMBED_MODES = {
  resolvePanel: "resolve-panel",
  assets: "assets",
  manage: "manage",
  canvas: "canvas", // 앱 전체를 캔버스 탭으로 — 씬을 쓰므로 main.tsx 가 보통 앱처럼 저장소를 부팅해 띄운다
  agent: "agent", // MV Agent 대화 칸만(components/agent-chat/AgentWindow) — 띄우면 메인 창의 옆 칸은 닫힌다
} as const;

type EmbedMode = (typeof EMBED_MODES)[keyof typeof EMBED_MODES];

const CANVAS_DEFAULT_RECT = { left: 100, top: 40, width: 1440, height: 900 };
const WINDOW_OPTIONS: Record<EmbedMode, { name: string; features: string }> = {
  "resolve-panel": { name: "contenthub-resolve-panel", features: "popup=yes,width=540,height=820" },
  assets: {
    name: "contenthub-assets",
    features: "popup=yes,width=1180,height=780,left=140,top=80",
  },
  manage: {
    name: "contenthub-manage",
    features: "popup=yes,width=1180,height=820,left=120,top=60",
  },
  canvas: {
    name: "contenthub-canvas",
    features: `popup=yes,width=${CANVAS_DEFAULT_RECT.width},height=${CANVAS_DEFAULT_RECT.height},left=${CANVAS_DEFAULT_RECT.left},top=${CANVAS_DEFAULT_RECT.top}`,
  },
  agent: {
    name: "contenthub-agent",
    features: "popup=yes,width=540,height=880,left=1320,top=60", // 화면이 작으면 브라우저가 안으로 끌어온다
  },
};

// 별도 창은 마지막으로 닫은 자리·크기에서 다시 뜬다(Jay 2026-11-11, docs/status/별도창_마지막자리_2026-11-11.md). 창이 닫힐 때(pagehide)
//  스스로 적는다 — 메인 창은 새로 고치면 창 참조를 잃는다. 크기는 바깥 크기다(크롬·엣지 157 의 window.open width/height 가 바깥 크기 — 실측).
//  `ch.` 로 시작하지 않는다(계정 전환에 지워지지 않게 — 자리는 이 PC 의 것).
const RECT_KEY = "mvhub.popupRect";
type WindowRect = { left: number; top: number; width: number; height: number };

// 최소화된 창은 -32000 을 준다 — 그런 값으로 열면 화면 밖에 뜬다
const isWindowRect = (r: unknown): r is WindowRect => {
  if (!r || typeof r !== "object") return false;
  const { left, top, width, height } = r as WindowRect;
  return [left, top, width, height].every(Number.isInteger)
    && Math.abs(left) < 20_000 && Math.abs(top) < 20_000 && width >= 200 && height >= 150 && width <= 10_000 && height <= 10_000;
};

function readRects(): Partial<Record<EmbedMode, unknown>> {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(RECT_KEY) ?? "{}");
    return value && typeof value === "object" ? value : {};
  } catch {
    return {};
  }
}

function savedRect(mode: EmbedMode): WindowRect | null {
  const rect = readRects()[mode];
  return isWindowRect(rect) ? rect : null;
}

export function sceneWindowDropRect(screenX: number, screenY: number): WindowRect {
  return { ...(savedRect(EMBED_MODES.canvas) ?? CANVAS_DEFAULT_RECT), left: screenX - 18, top: screenY - 16 };
}

const windowFeatures = (mode: EmbedMode, rect: WindowRect | null): string =>
  rect ? `popup=yes,width=${rect.width},height=${rect.height},left=${rect.left},top=${rect.top}` : WINDOW_OPTIONS[mode].features;

// 이 창이 있는 모니터 밖인가 — 브라우저는 '여러 화면 창 배치' 허락이 없으면 그 자리를 이 모니터 가장자리로 끌어온다(크롬·엣지 실측)
function offThisScreen(rect: WindowRect): boolean {
  const { availLeft = 0, availTop = 0, availWidth, availHeight } = window.screen as Screen & { availLeft?: number; availTop?: number };
  return rect.left < availLeft || rect.top < availTop || rect.left >= availLeft + availWidth || rect.top >= availTop + availHeight;
}

// 허락을 묻는다 — 처음 한 번 브라우저가 묻고, 허락했으면 곧바로 풀리고, 막았으면 곧바로 실패한다. 누른 흔적이 남은 창 열기 앞에서 부른다.
function askScreens(): Promise<unknown> | null {
  const get = (window as Window & { getScreenDetails?: () => Promise<unknown> }).getScreenDetails;
  return get ? get.call(window) : null;
}

/** 트레이 MV Assets 로 바로 연 어셋 창 — 본창이 연 어셋 창의 이름을 받아 같은 자리 기억을 쓰고 그 자리로 옮긴다(12-16). */
export function adoptAssetsWindowName(): void {
  window.name = WINDOW_OPTIONS.assets.name;
  const rect = savedRect(EMBED_MODES.assets);
  if (!rect) return;
  try {
    window.moveTo(rect.left, rect.top);
    window.resizeTo(rect.width, rect.height);
  } catch {
    /* 막혔다 — 뜬 자리 그대로 */
  }
}

/** 별도 창 부팅 — 닫힐 때 자리·크기를 적어 둔다. 메인 창(이름이 별도 창 이름이 아님)은 아무것도 안 한다. */
export function rememberEmbedWindowRect(): void {
  const mode = (Object.keys(WINDOW_OPTIONS) as EmbedMode[]).find((each) => WINDOW_OPTIONS[each].name === window.name);
  if (!mode) return;
  window.addEventListener("pagehide", () => {
    const rect = { left: window.screenX, top: window.screenY, width: window.outerWidth, height: window.outerHeight };
    if (!isWindowRect(rect)) return; // 지난 좋은 값을 남긴다
    try {
      localStorage.setItem(RECT_KEY, JSON.stringify({ ...readRects(), [mode]: rect }));
    } catch {
      /* 저장소가 막혔다 — 다음엔 처음 자리 */
    }
  });
}

// 캔버스 탭을 휠 클릭해 연 창인가 — 창 이름은 새로 고쳐도 남는다
export function isCanvasWindow(): boolean {
  return window.name === WINDOW_OPTIONS.canvas.name || isSceneWindow();
}

export const isWholeCanvasWindow = (): boolean => typeof window !== "undefined" && window.name === WINDOW_OPTIONS.canvas.name;

// 열어둔 창 참조를 기억 → 같은 버튼을 다시 누르면 그 창을 맨 앞으로 올린다(닫지 않음).
// 닫기는 창의 X 버튼으로. 사용자가 창을 직접 닫으면 .closed 가 true 라 다음 클릭에서 새로 연다.
const openWindows: Partial<Record<EmbedMode, Window | null>> = {};

// 이 창이 연 적 없는 캔버스 창을 다시 잡았는데 빈 창이 왔다 — 사실은 닫혀 있거나, 이름으로 닿지 않는 다른 메인 창의 창이다. 잠금으로 가른다.
//  두 창이 함께 쓰지 않는 쪽을 택한다: 쥔 곳이 있거나 읽지 못했으면 빈 창을 닫고 안내만 한다.
async function settleBlankCanvasWindow(w: Window, url: string, onElsewhere?: () => void): Promise<void> {
  let held = true;
  try {
    held = !!(await canvasLocks()?.query())?.held?.some((lock) => lock.name === CANVAS_LOCK);
  } catch {
    /* 잠금을 못 읽었다 */
  }
  if (held) {
    w.close();
    onElsewhere?.();
    return;
  }
  if (w.closed) return;
  try {
    w.location.href = url;
  } catch {
    /* same-origin defensive guard */
  }
  trackEmbedWindow(EMBED_MODES.canvas, w);
}

function isBlankWindow(w: Window): boolean {
  try {
    return w.location.href === "about:blank";
  } catch {
    return false; // 다른 문서면 빈 창이 아니다
  }
}

function trackEmbedWindow(mode: EmbedMode, w: Window | null): void {
  openWindows[mode] = w;
  if (mode === EMBED_MODES.canvas && w) setCanvasFloating(true); // 창이 켜져 알리기 전에도 이 창의 캔버스는 바로 비킨다
  if (w) followAppFocus(w);
  refreshOpen();
  try {
    w?.focus();
  } catch {
    /* same-origin defensive guard */
  }
}

// onElsewhere = 캔버스 창이 이미 다른 메인 창에 떠 있어 열지 않았을 때
export function openEmbedWindow(mode: EmbedMode, onElsewhere?: () => void): void {
  if (mode === EMBED_MODES.canvas && !canFloatCanvas()) return;
  if (mode === EMBED_MODES.canvas && (isSceneWindow() || !sceneDiscoveryReady || sceneWindowsCollecting)) {
    onElsewhere?.();
    return;
  }
  const existing = openWindows[mode];
  if (existing && !existing.closed) {
    try {
      existing.focus(); // 이미 떠 있으면 앞으로 가져와 바로 조작
    } catch {
      /* same-origin defensive guard */
    }
    if (mode === EMBED_MODES.assets) raiseWindows([existing], [], true); // 작게 내려 둔 창도 펼친다(12-16)
    return;
  }
  const url = `/?embed=${mode}&v=${Date.now()}`;
  const opts = WINDOW_OPTIONS[mode];
  if (window.name === opts.name) return; // 이 창이 그 창이다 — 같은 이름으로 열면 제 창을 다시 읽는다
  // 로컬 트레이 창은 허브가 먼저 올린다. 원격·차단 후 재시도는 누른 순간에 이름으로 찾아야 팝업 차단을 피할 수 있다.
  if (mode === EMBED_MODES.assets && assetsElsewhere && !retryAssetsOpen && ["localhost", "127.0.0.1", "[::1]"].includes(location.hostname)) {
    if (raisingAssets) return;
    raisingAssets = true;
    void raiseAssetsWindow().then(handled => {
      const current = openWindows[mode];
      if (!handled && (!current || current.closed)) openBrowserWindow(mode, url);
    }).finally(() => { raisingAssets = false; });
    return;
  }
  openBrowserWindow(mode, url, onElsewhere);
}

function openBrowserWindow(mode: EmbedMode, url: string, onElsewhere?: () => void): void {
  const opts = WINDOW_OPTIONS[mode];
  // 떠 있는 캔버스 창의 참조를 잃었다(이 창을 새로 고침) — 주소를 주면 그 창을 다시 읽으니 빈 주소로 그 창만 잡는다
  const reacquire = mode === EMBED_MODES.canvas && canvasWindowLive();
  if (mode === EMBED_MODES.canvas && !reacquire) beginCanvasHandoff(); // 열기 전에 — 새 창은 이 창의 sessionStorage 를 복사해 같은 인계 번호를 본다
  // window.open 에 주소를 준 창은 location.href 로 다시 불러오지 않는다(번들 재평가 + 부팅 API 세트 2회).
  const rect = savedRect(mode);
  // 옆 모니터 자리면 먼저 묻는다(열기가 누른 흔적을 써 버리기 전에) — 끌려온 채 열렸다가 허락되면 그 자리로 옮긴다. 다음부터는 바로 그 자리에 뜬다.
  const ask = !reacquire && rect && offThisScreen(rect) ? askScreens() : null;
  // 어셋 창은 열림 신호가 아직 도착하지 않았을 수도 있다. 기존 창은 새로 읽지 않고 빈 창에만 주소를 준다.
  const assets = mode === EMBED_MODES.assets;
  const w = window.open(reacquire || assets ? "" : url, opts.name, windowFeatures(mode, rect));
  const newAssets = assets && w && !w.closed && isBlankWindow(w);
  if (ask && rect) void ask.then(() => {
    if (w && !w.closed && (!assets || newAssets)) w.moveTo(rect.left, rect.top);
  }).catch(() => {}); // 막았거나 못 옮기면 끌려온 자리 그대로
  if (assets) {
    if (!w || w.closed) {
      retryAssetsOpen = true;
      flashMsg(t("어셋 창을 열지 못했습니다. 팝업을 허용하고 다시 눌러 주세요."));
      return;
    }
    retryAssetsOpen = false;
    if (newAssets) {
      setAssetsElsewhere(false);
      w.location.href = url;
    }
  }
  if (reacquire && w && isBlankWindow(w)) void settleBlankCanvasWindow(w, url, onElsewhere);
  else trackEmbedWindow(mode, w);
}

// 앱(이 창·별도 창)을 떠났다가 이 창으로 돌아오면 떠 있는 별도 창을 이 창 위로 올린다 — 초점은 이 창에 그대로(Jay 2026-10-26,
// docs/status/별도창_앞으로_2026-10-26.md). 웹은 초점 없이 다른 창을 올리지 못해(opener 의 창.focus() 도 누름이 없으면 아무 일 없음 — 실측)
// 로컬 허브가 Win32 로 올린다. 앱 안에서 옮긴 것(별도 창 ↔ 이 창)에는 올리지 않는다 — 별도 창을 이 창 뒤로 보낼 수 있게.
// 앱 안인지는 '마지막으로 초점을 잃은 때(이 창·별도 창의 blur)'에서 이 창 focus 까지의 틈으로 가른다 — 창 사이를 옮기면 blur 바로 뒤에 focus 가
// 오고, 다른 프로그램에 다녀오면 길다. 타이머로 재지 않는다(가려진 창의 타이머는 크롬이 1초 단위로 늦춰, 빨리 돌아오면 놓쳤다 — 실측).
// shortcut: 별도 창을 새로 고치면 이 창이 단 blur 듣기가 없어져 그 창 → 이 창도 '다녀옴'으로 보고 올린다(창을 다시 열면 다시 단다) — 문제가 되면 별도 창이 스스로 알리게.
const INSIDE_MS = 300;
let lastBlurAt = 0;
let following = false;

function noteBlur(): void {
  lastBlurAt = Date.now();
}

// restore = 단추로 부름 — 작게 내려 둔 창도 펼친다(앱으로 돌아올 때의 올리기는 내려 둔 창을 그대로 둔다)
function requestRaise(titles: string[], restore: boolean) {
  return jsonFetch<{ raised: number }>("/api/app-windows/raise", {
    method: "POST", body: JSON.stringify({ main: document.title, titles, ...(restore ? { restore } : {}) }),
  });
}

function raiseWindows(windows: Array<Window | null | undefined>, knownTitles: string[] = [], restore = false): void {
  const titles = [...new Set([...knownTitles, ...windows.flatMap((w) => {
    try {
      return w && !w.closed && w.document.title ? [w.document.title] : [];
    } catch {
      return [];
    }
  })])].filter(title => title.length <= 200);
  if (!titles.length) return;
  for (let start = 0; start < titles.length; start += 8) {
    void requestRaise(titles.slice(start, start + 8), restore).catch(() => {});
  }
}

function raisePopups(): void {
  if (Date.now() - lastBlurAt < INSIDE_MS) return; // 별도 창 → 이 창(앱 안)
  const scenes = [...sceneWindowStates.values()].filter(state => state.context.account === getAccountNamespace());
  raiseWindows([...Object.values(openWindows), ...scenes.map(state => state.window)], scenes.flatMap(state => sceneTitleForTarget(state.context) ?? []));
}

/** 떠 있는 캔버스 창을 앞으로 — 이 창에서 못 하는 일을 그 창에서 하도록 안내할 때. 창 참조가 없으면(이 창을 새로 고친 뒤) 안내만 남는다. */
export function bringCanvasForward(): boolean {
  const w = openWindows[EMBED_MODES.canvas];
  if (!w || w.closed) return false;
  try {
    w.focus();
  } catch {
    /* same-origin defensive guard */
  }
  raiseWindows([w]);
  return true;
}

function followAppFocus(w: Window): void {
  try {
    w.addEventListener("blur", noteBlur);
  } catch {
    /* same-origin defensive guard */
  }
  if (following) return;
  following = true;
  window.addEventListener("blur", noteBlur);
  window.addEventListener("focus", raisePopups);
}

// 머리줄 단추가 '그 창이 떠 있는 동안' 켜져 보이게 한다(Jay 2026-10-26). 창이 닫혔다는 신호가 따로 없어,
// 창이 하나라도 떠 있고 보는 단추가 있는 동안만 0.5초마다 .closed 를 본다.
// shortcut: 메인 창을 새로 고치면 창 참조를 잃어 떠 있는 창도 꺼져 보인다(다시 누르면 켜짐) — 이어져야 하면 창이 스스로 알리는 BroadcastChannel 로.
const openListeners = new Set<() => void>();
const lastOpen: Partial<Record<EmbedMode, boolean>> = {};
let openWatch: ReturnType<typeof setInterval> | null = null;

function isEmbedWindowOpen(mode: EmbedMode): boolean {
  const w = openWindows[mode];
  return (!!w && !w.closed) || (mode === EMBED_MODES.assets && assetsElsewhere);
}

function refreshOpen(): void {
  let changed = false;
  let anyOpen = false;
  for (const mode of Object.values(EMBED_MODES)) {
    const open = isEmbedWindowOpen(mode);
    if (open !== !!lastOpen[mode]) changed = true;
    if (mode === EMBED_MODES.canvas && !open && lastOpen[mode]) { // 이 창이 연 캔버스 창이 닫혔다 — 'closed' 신호를 못 받았어도
      if (canvasReturnRead) waitCanvasReturn();
      else setCanvasFloating(false);
    }
    lastOpen[mode] = open;
    if (open) anyOpen = true;
  }
  if (anyOpen && openListeners.size && !openWatch) openWatch = setInterval(refreshOpen, 500);
  if ((!anyOpen || !openListeners.size) && openWatch) {
    clearInterval(openWatch);
    openWatch = null;
  }
  if (changed) openListeners.forEach((listener) => listener());
}

function subscribeOpen(listener: () => void): () => void {
  openListeners.add(listener);
  watchAssetsElsewhere();
  refreshOpen();
  return () => {
    openListeners.delete(listener);
    refreshOpen();
  };
}

// 머리줄 단추를 켜진 채 다시 누르면 그 창을 닫는다(Jay 2026-10-26). 다른 자리의 '열기'는 지금처럼 앞으로 가져오기만 한다.
export function closeEmbedWindow(mode: EmbedMode): void {
  const w = openWindows[mode];
  try {
    if (w && !w.closed) w.close();
  } catch {
    /* same-origin defensive guard */
  }
  refreshOpen();
}

export function useEmbedWindowOpen(mode: EmbedMode): boolean {
  return useSyncExternalStore(subscribeOpen, () => !!lastOpen[mode]); // 확인해 둔 값 — 그리는 도중 .closed 가 바뀌어도 한 번의 그리기 안에서는 같다
}

// 어셋 창이 스스로 알린다(트레이 MV Assets, Jay 2026-12-16 — docs/status/어셋창_트레이입구_2026-12-16.md). 트레이로 먼저 띄운 어셋 창은
//  이 창이 연 창이 아니라 참조가 없다. 떠 있는 동안 잠금을 쥐고(창이 어떻게 끝나든 브라우저가 푼다) 켜질 때·물으면 "open", 닫을 때 "closed".
//  본창은 이것으로 [어셋] 단추를 켜고, 누르면 새로 열지 않고 그 창을 올린다.
export const ASSETS_WINDOW_TITLE = "Millionvolt Hub — Assets (구성)";
const ASSETS_CHANNEL = "mvhub-assets-window";
let assetsElsewhere = false;
let assetsWatch: BroadcastChannel | null = null;

export function announceAssetsWindow(): void {
  const announce = () => {
    if (typeof BroadcastChannel === "undefined") return;
    const channel = new BroadcastChannel(ASSETS_CHANNEL);
    channel.onmessage = (event) => {
      if (event.data === "ping") channel.postMessage("open");
    };
    channel.postMessage("open");
    window.addEventListener("pagehide", () => channel.postMessage("closed"));
  };
  const locks = canvasLocks();
  if (!locks) return announce();
  // 쥔 뒤에만 알린다 — 먼저 알리면 본창이 이 잠금을 먼저 얻어 살아 있는 이 창을 닫혔다고 본다
  void locks.request(ASSETS_CHANNEL, () => {
    announce();
    return new Promise<void>(() => {});
  }).catch(announce);
}

function setAssetsElsewhere(next: boolean): void {
  if (next === assetsElsewhere) return;
  assetsElsewhere = next;
  refreshOpen();
}

function watchAssetsElsewhere(): void {
  if (assetsWatch || typeof BroadcastChannel === "undefined" || window.name === WINDOW_OPTIONS.assets.name) return;
  assetsWatch = new BroadcastChannel(ASSETS_CHANNEL);
  assetsWatch.onmessage = (event) => {
    if (event.data === "open" || event.data === "closed") setAssetsElsewhere(event.data === "open");
    if (event.data === "open") waitAssetsWindowEnd();
  };
  assetsWatch.postMessage("ping");
}

// 닫힘 알림이 안 닿아도(창을 강제로 끝냄 등, 12-16 실측: 탭 닫기에서 'closed' 가 안 왔다) 어셋 창이 쥔 잠금을 기다리다 얻으면 끝난 것이다 — 얻자마자 놓는다
let assetsEndWait = false;
function waitAssetsWindowEnd(): void {
  const locks = canvasLocks();
  if (!locks || assetsEndWait) return;
  assetsEndWait = true;
  void locks.request(ASSETS_CHANNEL, () => {
    assetsEndWait = false;
    setAssetsElsewhere(false);
  }).catch(() => {
    assetsEndWait = false;
  });
}

let raisingAssets = false;
let retryAssetsOpen = false;

// 잠금이 없거나 조회하지 못하면 예전 열림 알림 대신 지금 보낸 ping의 답을 기다린다.
async function assetsWindowAlive(): Promise<boolean> {
  const locks = canvasLocks();
  if (locks) {
    try {
      const state = await beforeDeadline(locks.query(), Date.now() + 500);
      if (state) return !!state.held?.some(lock => lock.name === ASSETS_CHANNEL);
    } catch { /* 채널로 확인 */ }
  }
  const channel = assetsWatch;
  if (!channel) return false;
  let receive: (event: MessageEvent) => void;
  const reply = new Promise<boolean>(resolve => {
    receive = event => {
      if (event.data === "open" || event.data === "closed") resolve(event.data === "open");
    };
    channel.addEventListener("message", receive);
    channel.postMessage("ping");
  });
  try {
    return await beforeDeadline(reply, Date.now() + 500);
  } finally {
    channel.removeEventListener("message", receive!);
  }
}

async function raiseAssetsWindow(): Promise<boolean> {
  try {
    if (!await assetsWindowAlive()) {
      setAssetsElsewhere(false);
      return false;
    }
    const result = await beforeDeadline(requestRaise([ASSETS_WINDOW_TITLE], true), Date.now() + 1500);
    // 살아 있는 트레이 창은 브라우저가 이름으로 찾지 못해 중복으로 열릴 수 있다.
    if (!result || result.raised === 0) flashMsg(t("어셋 창이 이미 열려 있습니다. 작업 표시줄에서 확인해 주세요."));
    return true;
  } catch {
    return false;
  }
}

/** 본창이 떠 있나 — 본창은 평생 장면 쓰기 잠금을 쥔다. 못 읽으면 떠 있다고 본다(어셋 창의 공간 고르기를 숨겨 지금 동작 그대로). */
export async function mainWindowPresent(): Promise<boolean> {
  try {
    return (await canvasLocks()?.query())?.held?.some((lock) => lock.name === WRITER_LOCK) ?? true;
  } catch {
    return true;
  }
}

// 캔버스 창이 떠 있는가(Jay 2026-10-30, docs/status/캔버스_떠있는창_2026-10-30.md) — 떠 있는 동안 메인 창의 캔버스 자리는 알림만 보이고
// 탭 옆에 표시가 붙는다. 창 참조로는 메인 창을 새로 고치면 모르므로(위 shortcut) 캔버스 창이 스스로 알린다:
// 켜질 때·물으면 "open", 닫히거나 새로 고칠 때(pagehide) "closed". 메인 창은 켜질 때 한 번 묻는다.
const CANVAS_CHANNEL = "mvhub-canvas-window";
const RELOAD_GRACE_MS = 300; // "closed" 뒤 이 창이 연 창이 아직 살아 있으면 새로 고침이다 — 닫힘이 .closed 에 비치기를 기다리는 틈
// 캔버스 창이 평생 쥐는 잠금 — 창이 어떻게 끝나든 브라우저가 풀어 주고, 가려지거나 얼어도 풀리지 않는다(2026-10-31 실측). 창이 끝났을 수 있다는
// 신호로만 쓴다: 편집 권한을 주고받지 않는다(docs/status/캔버스_분리창_한곳쓰기_2026-10-31.md). 보안 문맥이 아닌 주소에는 API 가 없다 — 그때는 신호로만 안다.
const CANVAS_LOCK = "mvhub-canvas-window";
const canvasLocks = (): LockManager | undefined => (typeof navigator === "undefined" ? undefined : navigator.locks);
const ownLockClients = new Map<string, string>();
function rememberLockClient(name: string): void {
  const epoch = canvasTaskEpoch;
  void canvasLocks()?.query().then(snapshot => {
    const client = snapshot.held?.find(lock => lock.name === name)?.clientId;
    if (client && epoch === canvasTaskEpoch && !coordinatorLeaving) ownLockClients.set(name, client);
  }).catch(() => {});
}

/** 이 주소에서 캔버스를 별도 창으로 띄울 수 있나 — 잠금이 없으면 창의 끝을 확인할 근거가 없다. 무응답으로 돌려받으면 얼어 있던 창이 깨어나 두 창이 함께 쓴다. */
export const canFloatCanvas = (): boolean => !!canvasLocks();

/** 잠금이 없는 주소에 남은 캔버스 창(이 규칙 전부터 떠 있던 창의 새로 고침) — 알리기 전에 물러난다. 닫지 못해도 저장소를 열지 않아 쓰지 않는다. */
export function retireCanvasWindow(): boolean {
  if (canFloatCanvas()) return false;
  window.close();
  return true;
}

const CLAIM_WAIT_MS = 3000; // 새로 고침이면 옛 문서가 곧 푼다. 메인들의 감시 요청은 받자마자 끝난다
let wholeCanvasClaimed = false;

/** 캔버스 창 — 저장소를 열기 전에 잠금을 받는다. 시간 안에 못 받으면 다른 캔버스 창이 있거나 확인할 수 없는 것이다: 열지 않고 물러난다(이미 쥔 창이 얼어 있어도 창은 하나로 남는다). */
export function claimCanvasWindow(): Promise<boolean> {
  const locks = canvasLocks();
  if (!locks) return Promise.resolve(true);
  return new Promise((resolve) => {
    const giveUp = new AbortController();
    const timer = setTimeout(() => giveUp.abort(), CLAIM_WAIT_MS);
    void locks.request(CANVAS_LOCK, { signal: giveUp.signal }, () => {
      clearTimeout(timer);
      wholeCanvasClaimed = true;
      rememberLockClient(CANVAS_LOCK);
      resolve(true);
      return new Promise<void>(() => {}); // 평생 쥔다 — 창이 어떻게 끝나든 브라우저가 풀어 준다
    }).catch(() => {
      clearTimeout(timer);
      resolve(false);
    });
  });
}

export function announceCanvasWindow(): void {
  adoptOpenerCanvasMemory(); // 메인 창이 살아 있는 켜질 때 받아 둔다 — 각 저장소가 등록할 때 꺼내 간다(아래)
  const context = currentSceneWindow();
  if (context) {
    const channel = ensureSceneChannel();
    channel?.postMessage({ type: "open", context });
    window.addEventListener("pagehide", event => {
      returnCanvasMemory(event.persisted);
      channel?.postMessage({ type: "closed", context });
    });
    return;
  }
  if (typeof BroadcastChannel === "undefined") return;
  const channel = new BroadcastChannel(CANVAS_CHANNEL);
  channel.onmessage = (event) => {
    if (event.data === "ping") channel.postMessage("open");
    const message = event.data as { type?: string; request?: string; deadline?: number };
    if (message?.type === "writer-collect" && message.request && message.deadline && Date.now() < message.deadline) {
      const port = (window as unknown as Record<string, CanvasMemoryPort>)[MEMORY_PORT];
      void port?.prepare?.(undefined, message.request, message.deadline).then((ok) => {
        if (ok && activeWholePrepare === message.request && Date.now() < message.deadline!) window.close();
      });
    }
    if (message?.type === "writer-collect-cancel" && activeWholePrepare === message.request) activeWholePrepare = null;
  };
  channel.postMessage("open");
  window.addEventListener("pagehide", (event) => {
    returnCanvasMemory(event.persisted); // 'closed' 보다 먼저 — 메인 창이 캔버스를 다시 그리기 전에 되돌리기 기록을 받아 두게
    channel.postMessage("closed");
  });
}

let canvasFloating = false;
const floatingListeners = new Set<() => void>();
let floatingChannel: BroadcastChannel | null = null;
let closedTimer: ReturnType<typeof setTimeout> | undefined;
// 떠 있던 창이 닫힌 뒤 캔버스를 돌려주기 전의 읽기(저장소 다시 읽기) — 닫는 창의 마지막 알림은 오지 않을 수 있어, 그대로 돌려주면 메인 창이 낡은 씬을
//  그리고 다음 저장이 그 글을 덮는다(2026-10-31 실측, docs/status/캔버스_닫는순간_2026-10-31.md). 떠 있는 동안은 저장본을 그대로 받으므로 풀기 전에 읽는다.
let canvasReturnRead: (() => Promise<boolean>) | null = null;
let returnTurn = 0; // 돌려주기 시도 번호 — "open"·다시 열기가 오면 바뀌어, 진행 중인 읽기가 끝나도 풀지 않는다
let returnReading = false;
const RETURN_RETRY_MS = 1_000;
const RETURN_RETRY_MAX_MS = 30_000;

/** 메인 창 — 캔버스를 돌려주기 전에 부를 읽기를 단다. 없으면(분리 창·시험) 곧바로 푼다. */
export function setCanvasReturnRead(read: () => Promise<boolean>): void {
  canvasReturnRead = read;
}

let canvasFloatStart: (() => void) | null = null;
/** 메인 창 — 캔버스가 다른 창에 떴다는 것을 안 그 자리에서 부를 일을 단다(밀린 씬 쓰기 치우기, sceneStore). 그 뒤로 미루면 큐가 밀린 사이 떠 있음이 끝나 옛 연산이 재생된다. */
export function setCanvasFloatStart(run: () => void): void {
  canvasFloatStart = run;
}

function setCanvasFloating(next: boolean): void {
  clearTimeout(closedTimer);
  closedTimer = undefined;
  returnTurn += 1;
  returnReading = false;
  if (next === canvasFloating) return;
  canvasFloating = next;
  coordinatorEpoch += 1;
  if (next) canvasFloatStart?.();
  floatingListeners.forEach((listener) => listener());
  sceneWindowListeners.forEach(listener => listener());
}

// 읽기에 성공해야 푼다 — 실패한 채 풀면 낡은 보드가 열려 같은 소실이 난다. 낡은 보드를 여는 것보다 '떠 있음'이 남는 쪽이 안전하다.
// shortcut: 끝나지 않는 읽기(실패가 아니라 멈춤)는 다시 읽지 못해 떠 있음이 남는다 — 데이터는 안전하다. 실제로 겪으면 읽기에 제한 시간을 둔다.
async function returnCanvas(): Promise<void> {
  const read = canvasReturnRead;
  if (!read) return setCanvasFloating(false);
  const turn = returnTurn;
  returnReading = true;
  for (let wait = RETURN_RETRY_MS; turn === returnTurn; wait = Math.min(wait * 2, RETURN_RETRY_MAX_MS)) {
    if (await confirmCanvasReturns() && await findSceneWindows() && await read().catch(() => false)) {
      if (turn !== returnTurn) return;
      remoteCoordinator = null;
      confirmedCoordinatorReturns.clear();
      temporaryCoordinator = false;
      coordinatorEpoch += 1;
      const change = ++coordinatorChangeTurn;
      coordinatorChanging = true;
      setCanvasFloating(false);
      // 일지는 기존 메인 권한에서만 복구한다. 재검증 중 일반 입력은 아직 열지 않는다.
      const returned = returnTurn;
      const ready = !profileWriter || !promoteRead || await promoteRead().catch(() => false);
      if (returned !== returnTurn || change !== coordinatorChangeTurn) {
        if (change === coordinatorChangeTurn) coordinatorChanging = false;
        return;
      }
      coordinatorChanging = false;
      if (ready) { notifySceneWindows(); profileWriterListeners.forEach(fn => fn()); return; }
      temporaryCoordinator = true;
      setCanvasFloating(true);
      returnReading = true;
      const retry = returnTurn;
      setTimeout(() => { if (retry === returnTurn) void returnCanvas(); }, RETURN_RETRY_MS);
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, wait));
  }
}

// 닫힘 신호와 .closed 가 둘 다 와도 읽기는 한 번이다. 틈을 두는 까닭은 새로 고침과 가르고, 닫기 직전의 'saved' 가 닿을 시간을 주려는 것.
function waitCanvasReturn(): void {
  if (!canvasFloating || returnReading || closedTimer !== undefined) return;
  // 참조가 없으면(이 창을 새로 고친 뒤) 닫힌 것으로 본다 — 새로 고침이었다면 그 창이 켜지며 "open" 으로 다시 띄운다
  closedTimer = setTimeout(() => {
    closedTimer = undefined;
    void settleCanvasReturn();
  }, RELOAD_GRACE_MS);
}

// 잠금을 쥔 문서가 있으면 창은 살아 있다 — 돌려받지 않고 다시 기다린다. 새로 고친 창의 "open" 이 옛 문서의 잠금 해제보다 먼저 올 수 있어,
// 늦게 온 해제를 닫힘으로 믿으면 두 창이 함께 쓴다(2026-10-31 Codex 실측).
async function settleCanvasReturn(): Promise<void> {
  const turn = returnTurn; // 묻는 사이 "open" 이 오면 이 판단은 낡았다 — "open" 은 다시 오지 않으니 여기서 돌려받으면 두 창이 쓴다
  let held = false;
  try {
    held = !!(await canvasLocks()?.query())?.held?.some((lock) => lock.name === CANVAS_LOCK);
  } catch {
    /* 잠금을 못 읽었다 — 지금처럼 신호로 안다 */
  }
  if (turn !== returnTurn || !canvasFloating || returnReading || closedTimer !== undefined) return;
  if (held) {
    if (openWindows[EMBED_MODES.canvas]?.closed) openWindows[EMBED_MODES.canvas] = null; // 이 창이 연 창은 물러났고 다른 창이 떠 있다 — 다음 휠 클릭이 그 창을 확인하게
    watchCanvasWindow();
  } else if (!isEmbedWindowOpen(EMBED_MODES.canvas) && !coordinatorChanging) {
    remoteCoordinator = null;
    temporaryCoordinator = true;
    for (const pending of pendingCoordinatorMemory.splice(0)) receiveCanvasMemory(pending.memory, pending.context, pending.info);
    confirmedCoordinatorReturns.clear();
    announceSceneCoordinator();
    void returnCanvas();
  } else waitCanvasReturn();
}

function onCanvasMessage(event: MessageEvent): void {
  if (event.data === "open") {
    if (openWindows[EMBED_MODES.canvas]?.closed) { // 닫힌 창의 참조 — 지금 떠 있는 창은 이 창이 연 그 창이 아니다
      openWindows[EMBED_MODES.canvas] = null;
      lastOpen[EMBED_MODES.canvas] = false; // .closed 확인이 그 창이 닫혔다고 다시 풀지 않게
    }
    setCanvasFloating(true);
    watchCanvasWindow();
  } else if (event.data === "closed") waitCanvasReturn();
}

let watchingCanvas = false;

// 창이 쥔 잠금을 기다린다 — 받으면 창이 끝났거나 새로 고침이다. 곧바로 풀고 닫힘 신호와 같은 길을 탄다(새로 고침이면 새 문서의 "open" 이 다시 건다).
function watchCanvasWindow(): void {
  const locks = canvasLocks();
  if (!locks || watchingCanvas) return;
  watchingCanvas = true;
  void locks.request(CANVAS_LOCK, () => {
    watchingCanvas = false;
    waitCanvasReturn();
  }).catch(() => {
    watchingCanvas = false;
  });
}

/** 메인 창 부팅 — 첫 그리기 전에 떠 있는 창을 안다. 모른 채 그리면 그사이 배경 작업이 씬을 쓴다. 찾지 못하면 "open" 이 곧 알린다. */
export async function findFloatingCanvas(): Promise<void> {
  const account = getAccountNamespace(), epoch = canvasTaskEpoch;
  ensureCoordinatorChannel();
  probeCoordinator();
  try {
    const state = await canvasLocks()?.query();
    if (account !== getAccountNamespace() || epoch !== canvasTaskEpoch) return;
    if (!state?.held?.some((lock) => lock.name === CANVAS_LOCK)) return;
    if (!temporaryCoordinator && !remoteCoordinator) { confirmedCoordinatorReturns.clear(); remoteCoordinator = { account, documentId: "unknown" }; }
    setCanvasFloating(true);
    watchCanvasWindow();
  } catch {
    /* 잠금을 못 읽었다 — 지금처럼 신호로 안다 */
  }
}

/** 떠 있는 창이 살아 있다고 볼 수 있나 — 닫혀 돌아오는 중이면 아니다(새로 여는 길로 간다). 참조가 없으면 신호로만 안다. */
export function canvasWindowLive(): boolean {
  return canvasFloating && !openWindows[EMBED_MODES.canvas]?.closed;
}

function subscribeCanvasFloating(listener: () => void): () => void {
  floatingListeners.add(listener);
  if (!floatingChannel && typeof BroadcastChannel !== "undefined" && !isCanvasWindow()) {
    floatingChannel = new BroadcastChannel(CANVAS_CHANNEL);
    floatingChannel.onmessage = onCanvasMessage;
    floatingChannel.postMessage("ping"); // 이 창이 켜지기 전부터 떠 있던 캔버스 창
  }
  return () => {
    floatingListeners.delete(listener);
    if (floatingListeners.size || !floatingChannel) return;
    floatingChannel.close();
    floatingChannel = null;
  };
}

export function useCanvasFloating(): boolean {
  return useSyncExternalStore(subscribeCanvasFloating, isCanvasFloating);
}

/** 지금 이 창의 캔버스가 다른 창에 있나(떠 있거나 다른 메인 탭이 쓰고 있다) — 화면이 아닌 배경 작업(씬 쓰기)이 쉴지 볼 때. 캔버스 창에서는 늘 거짓. */
export function isCanvasFloating(): boolean {
  return canvasFloating || canvasFollower || (hubPaused && !flushingWriter);
}

let hubPaused = false;
let flushingWriter = false;
/** 새 입력과 배경 쓰기는 막되 이미 화면에 받은 입력을 동기로 확정하는 동안만 통과시킨다. */
export function flushWriterInput<T>(flush: () => T): T {
  flushingWriter = true;
  try { return flush(); } finally { flushingWriter = false; }
}
export function setHubCanvasPaused(paused: boolean): void {
  const changed = hubPaused !== paused || (!paused && sceneChildPreparing);
  hubPaused = paused;
  if (!paused) { activeScenePrepare = null; sceneChildPreparing = false; }
  floatingListeners.forEach((listener) => listener());
  if (changed) sceneWindowListeners.forEach(listener => listener());
}
let profileWriter = false;
const profileWriterListeners = new Set<() => void>();
export const hasProfileSceneWriter = (): boolean => profileWriter;
export function subscribeProfileSceneWriter(fn: () => void): () => void {
  profileWriterListeners.add(fn);
  return () => { profileWriterListeners.delete(fn); };
}

// 씬을 쓰는 메인 탭은 하나다(docs/status/배포전_남은제한_해결_2026-11-02.md) — 둘째 탭은 떠 있는 캔버스를 둔 메인 창과 같은 상태로 쉰다(쓰기 멈춤·저장본 따르기·보드 없음).
// 탭이 넘어가는 때는 쥔 문서가 끝날 때뿐이라 살아 있는 탭 사이의 인계가 없다. 잠금은 편집 권한이 아니라 '어느 문서가 쓰나'의 표식이다.
const WRITER_LOCK = "mvhub-scene-writer";
const WRITER_WAIT_MS = 500; // 새로 고침의 새 문서가 옛 문서의 해제보다 먼저 올 수 있다 — 탭 하나인데 안내가 비치지 않게 잠깐 기다린다
export const CANVAS_OTHER_TAB = "캔버스는 다른 탭에서 열려 있습니다. 그 탭을 닫으면 여기서 이어집니다";
let canvasFollower = false;
let promoteRead: (() => Promise<boolean>) | null = null;
let promotingWriter = false;

/** 실제 프로필 잠금을 얻은 메인 문서만 새로 고침 일지를 재생한다. */
export function canRecoverSceneUnload(account: string): boolean {
  return (profileWriter || promotingWriter) && !isCanvasWindow() && !isSceneWindow()
    && !canvasFloating && sceneDiscoveryReady && account === getAccountNamespace();
}

/** 메인 창 — 쓰는 탭이 되기 전에 부를 읽기(저장소 다시 읽기). 성공해야 쓰기가 풀린다. */
export function setSceneWriterRead(read: () => Promise<boolean>): void {
  promoteRead = read;
}

/** 이 탭이 다른 탭에 캔버스를 내주고 쉬는 중인가 — 안내 글자를 고를 때. */
export const isCanvasFollower = (): boolean => canvasFollower;

export function useCanvasFollower(): boolean {
  return useSyncExternalStore(subscribeCanvasFloating, () => canvasFollower);
}

async function promoteToWriter(): Promise<void> {
  for (let wait = RETURN_RETRY_MS; ; wait = Math.min(wait * 2, RETURN_RETRY_MAX_MS)) { // 실패한 채 풀면 낡은 보드가 열려 같은 소실이 난다(returnCanvas 와 같은 규칙)
    await findFloatingCanvas();
    if (await findSceneWindows()) {
      promotingWriter = true;
      try {
        if (!promoteRead || (await promoteRead().catch(() => false))) break;
      } finally { promotingWriter = false; }
    }
    await new Promise((resolve) => setTimeout(resolve, wait));
  }
  canvasFollower = false;
  profileWriter = true;
  profileWriterListeners.forEach((fn) => fn());
  floatingListeners.forEach((listener) => listener());
  sceneWindowListeners.forEach(listener => listener());
  if (canvasRestoring) void restoreCanvasDocument();
}

/** 메인 창 부팅 — 첫 그리기 전에 쓰는 탭인지 정한다. 평생 쥐는 잠금이라 잠금의 Promise 는 기다리지 않는다(기다리면 첫 화면이 안 뜬다). */
export function claimSceneWriter(): Promise<void> {
  const locks = canvasLocks();
  if (!locks) return Promise.resolve();
  return new Promise((resolve) => {
    let waited = false;
    const timer = setTimeout(() => {
      waited = true;
      canvasFollower = true;
      resolve();
    }, WRITER_WAIT_MS);
    void locks.request(WRITER_LOCK, () => {
      clearTimeout(timer);
      rememberLockClient(WRITER_LOCK);
      if (waited) void promoteToWriter();
      else {
        canvasFollower = false;
        profileWriter = true;
        profileWriterListeners.forEach((fn) => fn());
        resolve();
      }
      return new Promise<void>(() => {}); // 평생 쥔다 — 문서가 어떻게 끝나든 브라우저가 풀어 준다
    }).catch(() => {
      clearTimeout(timer);
      resolve();
    });
  });
}

export interface SceneWindowContext extends SceneTarget {
  windowId: string;
  documentId: string;
  handoffId: string;
  documentSequence?: number;
}
export interface SceneWindowState {
  context: SceneWindowContext;
  phase: "preparing" | "open" | "returning";
  window?: Window;
  turn: number;
  watch?: AbortController;
  pendingReady?: SceneWindowContext;
}
export type SceneWindowOpenResult = { ok: true; context: SceneWindowContext }
  | { ok: false; reason: "blocked" | "busy" | "elsewhere" | "save" | "unavailable" };
const SCENE_LOCK_PREFIX = "mvhub-canvas-scene:";
const SCENE_CHANNEL = "mvhub-canvas-scenes";
const PAGE_OPEN_CHANNEL = "mvhub-canvas-page-open";
export type PageOpenResult = "opened" | "rejected" | "timeout";
export function requestPageOpen(sceneId: string): Promise<PageOpenResult> {
  const context = currentSceneWindow();
  if (!context || typeof BroadcastChannel === "undefined") return Promise.resolve("rejected");
  const channel = new BroadcastChannel(PAGE_OPEN_CHANNEL), requestId = nonce(), deadline = Date.now() + 5000;
  return new Promise(resolve => {
    const finish = (result: PageOpenResult) => { clearTimeout(timer); channel.close(); resolve(result); };
    const timer = setTimeout(() => finish("timeout"), 5000);
    channel.onmessage = event => {
      const data = event.data;
      if (Date.now() > deadline || getAccountNamespace() !== context.account || data?.type !== "open-scene-result" || data.requestId !== requestId
        || !validSceneContext(data.context) || !sameContext(context, data.context)) return;
      if (data.result === "opened" || data.result === "rejected") finish(data.result);
    };
    channel.postMessage({ type: "open-scene", requestId, deadline, context, sceneId });
  });
}
export function onPageOpenRequest(open: (sceneId: string, sourceId: string) => boolean): () => void {
  if (typeof BroadcastChannel === "undefined") return () => {};
  const channel = new BroadcastChannel(PAGE_OPEN_CHANNEL);
  const handled = new Map<string, number>();
  channel.onmessage = event => {
    const data = event.data, now = Date.now();
    if (data?.type !== "open-scene" || !isSceneCoordinator() || !ownsTabList() || typeof data.requestId !== "string"
      || typeof data.deadline !== "number" || data.deadline < now || data.deadline > now + 5000 || typeof data.sceneId !== "string"
      || !validSceneContext(data.context) || !acceptsSceneHandover(data.context) || data.context.bucket !== canvasSceneTarget(data.sceneId).bucket) return;
    for (const [id, expiry] of handled) if (expiry < now) handled.delete(id);
    if (handled.has(data.requestId)) return;
    handled.set(data.requestId, data.deadline);
    const result: PageOpenResult = open(data.sceneId, data.context.sceneId) ? "opened" : "rejected";
    channel.postMessage({ type: "open-scene-result", requestId: data.requestId, context: data.context, result });
  };
  return () => channel.close();
}
const SCENE_CONTEXT_KEY = "mvhub.canvasSceneContext";
export const SCENE_TAB_MIME = "application/x-mvhub-scene-tab";
export const canvasSceneWindowTitle = (name: string): string => `${name.slice(0, 194)} — 캔버스`;
function sceneTitleForTarget(target: SceneTarget): string | undefined {
  const scene = readWorkingBucket(target.bucket).find(scene => scene.id === target.sceneId);
  return scene && canvasSceneWindowTitle(scene.name);
}
export const hasSceneTabDrag = (transfer: DataTransfer): boolean => Array.from(transfer.types).includes(SCENE_TAB_MIME);
export function sceneTabDragData(sceneId: string): string {
  const target = canvasSceneTarget(sceneId);
  const context = currentSceneWindow() ?? sceneWindowStates.get(sceneKey(target))?.context;
  return JSON.stringify({ origin: window.location.origin, ...target, windowId: context?.windowId ?? "", handoffId: context?.handoffId ?? "" });
}
export function readSceneTabDrag(transfer: DataTransfer): SceneWindowContext | null {
  if (!hasSceneTabDrag(transfer) || !isSceneCoordinator() || !ownsTabList()) return null;
  try {
    const value = JSON.parse(transfer.getData(SCENE_TAB_MIME));
    if (!value || value.origin !== window.location.origin || value.account !== getAccountNamespace()
      || typeof value.bucket !== "string" || typeof value.sceneId !== "string") return null;
    const state = sceneWindowStates.get(sceneKey(value));
    return state?.phase === "open" && state.context.windowId !== "unknown" && state.context.windowId === value.windowId
      && state.context.handoffId === value.handoffId ? { ...state.context } : null;
  } catch { return null; }
}
const sceneKey = (target: SceneTarget) => JSON.stringify([target.account, target.bucket, target.sceneId]);
const sceneWindowName = (target: SceneTarget) => `contenthub-scene-${encodeURIComponent(sceneKey(target))}`;
export const sceneWindowLock = (target: SceneTarget): string => SCENE_LOCK_PREFIX + sceneKey(target);
const nonce = () => `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
const sameTarget = (a: SceneTarget, b: SceneTarget) => sceneKey(a) === sceneKey(b);
const sameContext = (a: SceneWindowContext, b: SceneWindowContext) => sameTarget(a, b)
  && a.windowId === b.windowId && a.documentId === b.documentId && a.handoffId === b.handoffId;
function validSceneContext(value: unknown): value is SceneWindowContext {
  if (!value || typeof value !== "object") return false;
  const item = value as Record<string, unknown>;
  return ["account", "bucket", "sceneId", "windowId", "documentId", "handoffId"].every(key => typeof item[key] === "string" && !!item[key])
    && (item.bucket as string).split("::")[0] === item.account
    && (item.documentSequence === undefined || Number.isSafeInteger(item.documentSequence) && (item.documentSequence as number) >= 0);
}
export const isSceneWindow = (): boolean => typeof window !== "undefined" && typeof window.name === "string" && window.name.startsWith("contenthub-scene-");
export const canvasSceneTarget = (sceneId: string): SceneTarget => ({ account: getAccountNamespace(), bucket: currentSceneWindow()?.bucket ?? `${getAccountNamespace()}::_none`, sceneId });
let ownSceneContext: SceneWindowContext | null | undefined;
export function currentSceneWindow(): SceneWindowContext | null {
  if (ownSceneContext !== undefined) return ownSceneContext;
  ownSceneContext = null;
  if (!isSceneWindow()) return null;
  try {
    const query = new URLSearchParams(window.location.search);
    const target = { account: query.get("account")!, bucket: query.get("bucket")!, sceneId: query.get("scene")! };
    const stored = JSON.parse(sessionStorage.getItem(SCENE_CONTEXT_KEY) ?? "null") as SceneWindowContext | null;
    const value = { ...target, windowId: query.get("windowId")!, handoffId: query.get("handoffId")!, documentId: nonce(), documentSequence: (stored?.documentSequence ?? 0) + 1 };
    if (!validSceneContext(value) || !validSceneContext(stored) || target.account !== getAccountNamespace() || window.name !== sceneWindowName(target)
      || !sameTarget(stored, value) || stored.windowId !== value.windowId || stored.handoffId !== value.handoffId) return null;
    sessionStorage.setItem(SCENE_CONTEXT_KEY, JSON.stringify(value));
    ownSceneContext = value;
  } catch { /* 일치하는 문맥 없이는 부팅하지 않는다 */ }
  return ownSceneContext;
}
const sceneWindowStates = new Map<string, SceneWindowState>();
const sceneOwnershipEpochs = new Map<string, number>();
const sceneWindowListeners = new Set<() => void>();
let sceneWindowSnapshot: readonly SceneWindowState[] = [];
let sceneDiscoveryReady = true;
let sceneChannel: BroadcastChannel | null = null;
let sceneWindowsCollecting = false;
let collectionTurn = 0;
type WriterFreeze = { request: string; account: string; release: () => void; timer?: ReturnType<typeof setTimeout> };
let writerFreeze: WriterFreeze | null = null;
type WriterTargets = { identity: CoordinatorIdentity; states: CoordinatorTransfer["states"] };
const writerRequests = new Map<string, (value: WriterTargets | null) => void>();
type CoordinatorIdentity = { account: string; documentId: string };
type CanvasReturn = { id: string; account: string; generation?: string | null; coordinator?: CoordinatorIdentity };
type ReturnReceipt = { info: CanvasReturn; context?: SceneWindowContext; memory: Record<string, unknown>; taken: string[]; confirmed: boolean; transferred?: boolean };
type CoordinatorTransfer = {
  account: string;
  handoffId?: string | null;
  states: Array<Pick<SceneWindowState, "context" | "phase" | "pendingReady">>;
  returns: ReturnReceipt[];
  parts?: Record<string, unknown>;
};
const COORDINATOR_CHANNEL = "mvhub-canvas-coordinator";
const COORDINATOR_MEMORY = "__sceneCoordinator";
const coordinatorDocumentId = nonce();
const coordinatorRole = typeof window === "undefined" ? "main" : isSceneWindow() ? "scene" : isWholeCanvasWindow() ? "whole" : "main";
let coordinatorEpoch = 0;
let coordinatorChanging = false;
let wholeCoordinatorReady = false;
let wholeCoordinatorAdopting = false;
let wholeCoordinatorAccount: string | null = null;
let temporaryCoordinator = false;
let remoteCoordinator: CoordinatorIdentity | null = null;
let coordinatorChannel: BroadcastChannel | null = null;
let coordinatorProbe: string | null = null;
const coordinatorRequests = new Map<string, (transfer: CoordinatorTransfer | null | undefined) => void>();
const returnReceipts = new Map<string, ReturnReceipt>();
const endedCoordinatorDocuments = new Set<string>();
const pendingCoordinatorMemory: Array<{ memory: Record<string, unknown>; context: SceneWindowContext; info?: CanvasReturn }> = [];
const confirmedCoordinatorReturns = new Set<string>();
let settleReceiver: (context?: SceneWindowContext) => Promise<boolean> = () => Promise.resolve(true);
let coordinatorLeaving = false;
let discoveryTurn = 0;
let coordinatorChangeTurn = 0;
let canvasRestoring = false;
let restoreTurn = 0;
let canvasTaskEpoch = 0;
let recheckCanvasLease: () => Promise<boolean> = async () => true;
export function setCanvasLeaseRecheck(recheck: () => Promise<boolean>): void { recheckCanvasLease = recheck; }

/** 창을 열기 전 flush 동안 새 씬 이동을 막는다. 실패하면 기존 편집을 그대로 돌려준다. */
export function beginCanvasCoordinatorHandoff(): () => void {
  const turn = ++coordinatorChangeTurn;
  coordinatorChanging = true;
  notifySceneWindows();
  return () => { if (turn === coordinatorChangeTurn) { coordinatorChanging = false; notifySceneWindows(); } };
}

/** 허브 임대와 별개인 수명·반환 담당. 새 통째 문서는 잠금을 얻어도 인수 전에는 담당하지 않는다. */
export function isSceneCoordinator(): boolean {
  return coordinatorRole !== "scene" && (coordinatorRole === "whole" ? wholeCoordinatorReady && wholeCoordinatorAccount === getAccountNamespace()
    : (profileWriter || !canvasLocks()) && (!remoteCoordinator || temporaryCoordinator));
}

function coordinatorSnapshot(): CoordinatorTransfer {
  const account = getAccountNamespace();
  const parts: Record<string, unknown> = Object.fromEntries(coordinatorPartMemory);
  eachMemoryPart((part, name) => { if (part.saveCoordinator) parts[name] = part.saveCoordinator(); });
  return structuredClone({ account, handoffId: canvasHandoffId(), states: [...sceneWindowStates.values()].filter(state => state.context.account === account).map(({ context, phase, pendingReady }) => ({ context, phase, pendingReady })),
    returns: [...returnReceipts.values()].filter(receipt => receipt.info.account === account), parts });
}

function restoreCoordinator(transfer: CoordinatorTransfer): boolean {
  if (transfer.account !== getAccountNamespace() || !Array.isArray(transfer.states) || !Array.isArray(transfer.returns)
    || transfer.states.some(state => !state || !validSceneContext(state.context) || state.context.account !== transfer.account
      || !["preparing", "open", "returning"].includes(state.phase) || state.pendingReady && !validSceneContext(state.pendingReady))
    || transfer.returns.some(receipt => !receipt || typeof receipt.info?.id !== "string" || receipt.info.account !== transfer.account
      || typeof receipt.confirmed !== "boolean" || !Array.isArray(receipt.taken) || receipt.taken.some(name => typeof name !== "string")
      || !receipt.memory || typeof receipt.memory !== "object" || receipt.context && (!validSceneContext(receipt.context) || receipt.context.account !== transfer.account))) return false;
  if (transfer.handoffId !== undefined) {
    if (transfer.handoffId !== null && typeof transfer.handoffId !== "string") return false;
    try {
      if (transfer.handoffId === null) sessionStorage.removeItem(HANDOFF_KEY);
      else sessionStorage.setItem(HANDOFF_KEY, transfer.handoffId);
    } catch { return false; }
  }
  for (const [name, value] of Object.entries(transfer.parts ?? {})) {
    const part = memoryParts.get(name);
    if (part?.loadCoordinator) part.loadCoordinator(structuredClone(value));
    else coordinatorPartMemory.set(name, value);
  }
  for (const saved of transfer.states) {
    const previous = sceneWindowStates.get(sceneKey(saved.context));
    if (previous && previous.context.windowId !== "unknown" && (previous.context.windowId !== saved.context.windowId
      || previous.context.handoffId !== saved.context.handoffId || (previous.context.documentSequence ?? 0) > (saved.context.documentSequence ?? 0))) continue;
    const state = registerSceneWindow(saved.context, previous?.window);
    state.phase = saved.phase === "preparing" ? "returning" : saved.phase;
    state.pendingReady = saved.pendingReady;
    // 옛 문서의 ready 약속은 옮길 수 없어 새 담당자가 저장 확정부터 다시 확인한다.
    delete state.pendingReady;
    if (saved.pendingReady) void acceptSceneReady(saved.pendingReady);
    memoryParts.forEach(part => part.begin?.(state.context));
  }
  for (const receipt of transfer.returns) {
    if (receipt.info.account !== transfer.account || returnReceipts.has(receipt.info.id)) continue;
    if (!receipt.confirmed) {
      const taken = receiveCanvasMemory(receipt.memory, receipt.context, receipt.info);
      if (!receipt.taken.every(name => taken.includes(name))) return false;
      const adopted = returnReceipts.get(receipt.info.id);
      if (adopted) adopted.transferred = receipt.transferred;
    }
    else returnReceipts.set(receipt.info.id, receipt);
  }
  replaySceneMemories();
  notifySceneWindows();
  return true;
}

async function confirmCanvasReturns(context?: SceneWindowContext): Promise<boolean> {
  const account = getAccountNamespace(), epoch = canvasTaskEpoch;
  for (;;) {
    const waiting = [...returnReceipts.values()].filter(receipt => receipt.info.account === getAccountNamespace() && !receipt.confirmed && (!context || !receipt.context || sameContext(receipt.context, context)));
    if (!await settleReceiver(context).catch(() => false)) return false;
    if (account !== getAccountNamespace() || epoch !== canvasTaskEpoch) return false;
    for (const receipt of waiting) {
      receipt.confirmed = true;
      for (const [name, part] of memoryParts) if (part.durable) delete receipt.memory[name];
    }
    announceConfirmedReturns(waiting.map(receipt => receipt.info.id));
    if (![...returnReceipts.values()].some(receipt => receipt.info.account === getAccountNamespace() && !receipt.confirmed && (!context || !receipt.context || sameContext(receipt.context, context)))) return true;
  }
}

function announceConfirmedReturns(ids: string[]): void {
  if (ids.length && coordinatorRole === "whole" && isSceneCoordinator()) ensureCoordinatorChannel()?.postMessage({
    type: "confirmed", identity: { account: getAccountNamespace(), documentId: coordinatorDocumentId }, ids,
  });
}
function trimCoordinatorMemory(ids: string[]): void {
  if (coordinatorRole !== "main") return;
  const account = getAccountNamespace();
  for (const id of ids) confirmedCoordinatorReturns.add(JSON.stringify([account, id]));
  const paired: string[] = [];
  for (let at = pendingCoordinatorMemory.length - 1; at >= 0; at--) {
    const info = pendingCoordinatorMemory[at].info;
    const key = info && JSON.stringify([info.account, info.id]);
    if (key && confirmedCoordinatorReturns.has(key)) { pendingCoordinatorMemory.splice(at, 1); paired.push(key); }
  }
  for (const key of paired) confirmedCoordinatorReturns.delete(key);
}

function coordinatorPort(): CanvasMemoryPort | null {
  if (!remoteCoordinator || temporaryCoordinator) return null;
  try {
    const child = openWindows.canvas;
    return child && !child.closed ? (child as unknown as Record<string, CanvasMemoryPort>)[MEMORY_PORT] ?? null : null;
  } catch { return null; }
}

async function transferCoordinator(identity: CoordinatorIdentity, child?: Window, requestDeadline?: number): Promise<CoordinatorTransfer | null | undefined> {
  if (isCanvasWindow() || !profileWriter) return undefined;
  if (coordinatorLeaving || identity.account !== getAccountNamespace() || sceneWindowsCollecting
    || endedCoordinatorDocuments.has(identity.documentId) || requestDeadline !== undefined && !Number.isFinite(requestDeadline)) return null;
  const account = getAccountNamespace();
  // 100ms 재요청보다 긴 250ms를 인수 응답 전달에 남긴다.
  const deadline = requestDeadline === undefined ? Date.now() + OPENER_SETTLE_WAIT_MS : Math.min(Date.now() + OPENER_SETTLE_WAIT_MS, requestDeadline - 250);
  if (requestDeadline !== undefined && Date.now() >= deadline) return null;
  // 새 문서의 요청이 옛 문서의 채널 반환보다 먼저 와도 그 책임을 건너뛰지 않는다.
  while (remoteCoordinator && !temporaryCoordinator && remoteCoordinator.documentId !== "unknown" && remoteCoordinator.documentId !== identity.documentId) {
    if (Date.now() >= deadline || child?.closed || coordinatorLeaving || account !== getAccountNamespace()) return null;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  const turn = ++coordinatorChangeTurn;
  coordinatorChanging = true;
  flushWriterInput(flushCanvasMemoryReturn);
  try {
    // 접수 중인 ready와 반환은 원래 문맥에서 끝낸 뒤 넘긴다.
    while ([...sceneWindowStates.values()].some(state => state.pendingReady)) {
      if (Date.now() >= deadline || child?.closed) return null;
      await new Promise(resolve => setTimeout(resolve, 20));
      if (account !== getAccountNamespace() || turn !== coordinatorChangeTurn || coordinatorLeaving) return null;
    }
    if (!await confirmCanvasReturns() || account !== getAccountNamespace() || child?.closed || endedCoordinatorDocuments.has(identity.documentId)) return null;
    const snapshot = await canvasLocks()?.query();
    if (!snapshot || !snapshot.held?.some(lock => lock.name === CANVAS_LOCK) || account !== getAccountNamespace()
      || turn !== coordinatorChangeTurn || coordinatorLeaving) return null;
    // 마지막 조회를 기다리는 동안 받은 반환은 원래 수신자가 먼저 확정한다.
    if ([...returnReceipts.values()].some(receipt => receipt.info.account === account && !receipt.confirmed)
      || [...sceneWindowStates.values()].some(state => state.pendingReady)) return null;
    if ([...memoryParts.values()].some(part => part.canTransferCoordinator && !part.canTransferCoordinator())) return null;
    if (endedCoordinatorDocuments.has(identity.documentId) || child?.closed || requestDeadline !== undefined && Date.now() >= deadline) return null;
    eachMemoryPart(part => part.begin?.());
    const transfer = coordinatorSnapshot();
    for (const state of sceneWindowStates.values()) { state.turn += 1; state.watch?.abort(); state.watch = undefined; }
    if (remoteCoordinator?.documentId !== identity.documentId || remoteCoordinator.account !== identity.account) confirmedCoordinatorReturns.clear();
    remoteCoordinator = identity;
    coordinatorProbe = null;
    temporaryCoordinator = false;
    if (child) openWindows.canvas = child;
    setCanvasFloating(true);
    watchCanvasWindow();
    coordinatorEpoch += 1;
    eachMemoryPart(part => part.acceptedCoordinator?.());
    notifySceneWindows();
    return transfer;
  } catch { return null; }
  finally { if (turn === coordinatorChangeTurn) coordinatorChanging = false; }
}

function ensureCoordinatorChannel(): BroadcastChannel | null {
  if (coordinatorChannel || typeof BroadcastChannel === "undefined") return coordinatorChannel;
  coordinatorChannel = new BroadcastChannel(COORDINATOR_CHANNEL);
  coordinatorChannel.onmessage = event => {
    const message = event.data as { type?: string; identity?: CoordinatorIdentity; request?: string; deadline?: number; receiver?: string; ok?: boolean; targets?: WriterTargets | null; transfer?: CoordinatorTransfer; memory?: Record<string, unknown>; info?: CanvasReturn; ids?: string[] };
    if (message.identity?.account !== getAccountNamespace() || typeof message.identity.documentId !== "string") return;
    if (message.type === "writer-targets" && message.request && message.receiver === coordinatorDocumentId) {
      writerRequests.get(message.request)?.(message.targets ?? null);
    } else if (message.type === "writer-settled" && message.request && message.receiver === coordinatorDocumentId) {
      wholeSettlements.get(message.request)?.(message.identity, message.ok === true);
    } else if ((message.type === "writer-settle" || message.type === "writer-collect") && message.request && message.deadline && message.receiver === coordinatorDocumentId && isSceneCoordinator()) {
      const { request, deadline, identity, type } = message;
      const port = (window as unknown as Record<string, CanvasMemoryPort>)[MEMORY_PORT];
      void (type === "writer-collect" ? port.prepare!(undefined, request, deadline) : port.settled()).then(ok => {
        if (identity.account !== getAccountNamespace() || coordinatorLeaving || Date.now() >= deadline) return;
        if (type === "writer-collect") { if (ok && activeWholePrepare === request) window.close(); }
        else coordinatorChannel?.postMessage({ type: "writer-settled", identity: { account: identity.account, documentId: coordinatorDocumentId }, receiver: identity.documentId, request, ok });
      });
    } else if (message.type === "writer-freeze" && message.request && message.deadline && message.receiver === coordinatorDocumentId && isSceneCoordinator()) {
      const { request, deadline, identity } = message;
      void freezeWriterTargets(request, deadline).then(targets => coordinatorChannel?.postMessage({ type: "writer-targets", identity, receiver: identity.documentId, request, targets }));
    } else if (message.type === "writer-cancel" && message.request && message.receiver === coordinatorDocumentId) {
      cancelWriterPrepare(message.request);
    } else if (message.type === "available" && isSceneWindow()) {
      const pending = pendingSceneReady;
      if (pending && Date.now() < pending.deadline) ensureSceneChannel()?.postMessage({ type: "ready", ...pending });
    } else if (message.type === "take" && message.request && profileWriter && !isCanvasWindow()) {
      const { identity, request, deadline } = message;
      void transferCoordinator(identity, undefined, deadline).then(transfer => coordinatorChannel?.postMessage({ type: "grant", identity, request, transfer }));
    } else if (message.type === "grant" && message.identity.documentId === coordinatorDocumentId && message.request) {
      coordinatorRequests.get(message.request)?.(message.transfer);
    } else if (message.type === "confirmed" && remoteCoordinator?.documentId === message.identity.documentId && !temporaryCoordinator
      && Array.isArray(message.ids) && message.ids.every(id => typeof id === "string" && !!id)) {
      trimCoordinatorMemory(message.ids);
    } else if (message.type === "ping" && isWholeCanvasWindow() && isSceneCoordinator()) {
      coordinatorChannel?.postMessage({ type: "observe", identity: { account: getAccountNamespace(), documentId: coordinatorDocumentId }, request: message.request, transfer: coordinatorSnapshot() });
    } else if (message.type === "observe" && !isCanvasWindow() && message.transfer && !endedCoordinatorDocuments.has(message.identity.documentId)) {
      if (!message.request) { probeCoordinator(); return; }
      if (message.request !== coordinatorProbe) return;
      coordinatorProbe = null;
      if (remoteCoordinator?.documentId !== message.identity.documentId || remoteCoordinator.account !== message.identity.account) confirmedCoordinatorReturns.clear();
      remoteCoordinator = message.identity;
      setCanvasFloating(true);
      if (Array.isArray(message.transfer.returns)) trimCoordinatorMemory(message.transfer.returns
        .filter(receipt => receipt?.confirmed === true && receipt.info?.account === getAccountNamespace() && typeof receipt.info.id === "string")
        .map(receipt => receipt.info.id));
      // 관측 창에는 반환·메모리를 접수하지 않는다.
      for (const saved of message.transfer.states) if (validSceneContext(saved.context) && saved.context.account === getAccountNamespace()) registerSceneWindow(saved.context);
    } else if (message.type === "return" && message.memory && message.info && !isCanvasWindow() && profileWriter) {
      receiveWholeReturn(message.memory, message.identity, message.info);
      waitCanvasReturn();
    }
  };
  probeCoordinator();
  return coordinatorChannel;
}

function probeCoordinator(): void {
  if (!coordinatorChannel) return;
  coordinatorProbe = nonce();
  coordinatorChannel.postMessage({ type: "ping", identity: { account: getAccountNamespace(), documentId: coordinatorDocumentId }, request: coordinatorProbe });
}

function announceSceneCoordinator(): void {
  if (isSceneCoordinator()) ensureCoordinatorChannel()?.postMessage({ type: "available", identity: { account: getAccountNamespace(), documentId: coordinatorDocumentId } });
}

/** 통째 문서의 부팅 관문. J5 해제와 무관하게 인수·잠금 대조를 먼저 끝낸다. */
export async function adoptCanvasCoordinator(): Promise<boolean> {
  if (!isWholeCanvasWindow() || !wholeCanvasClaimed) return false;
  wholeCoordinatorAdopting = true;
  const identity = { account: getAccountNamespace(), documentId: coordinatorDocumentId };
  const task = canvasTaskEpoch;
  const valid = () => identity.account === getAccountNamespace() && task === canvasTaskEpoch && !coordinatorLeaving;
  wholeCoordinatorAccount = identity.account;
  let adopted = false;
  ensureCoordinatorChannel();
  try {
    if (!await findSceneWindows() || !valid()) return false;
    const deadline = Date.now() + OPENER_SETTLE_WAIT_MS;
    let transfer: CoordinatorTransfer | null | undefined;
    while (valid() && Date.now() < deadline) {
      const direct = await beforeDeadline(Promise.resolve(openerPort()?.takeCoordinator?.(identity, window, deadline)), deadline);
      if (direct === false || !valid()) return false;
      transfer = direct;
      if (transfer === undefined) {
        const snapshot = await beforeDeadline(Promise.resolve(canvasLocks()?.query()), deadline);
        if (snapshot === false || !valid()) return false;
        if (snapshot?.held?.some(lock => lock.name === WRITER_LOCK)) {
          const request = nonce();
          transfer = await new Promise<CoordinatorTransfer | null | undefined>(resolve => {
            const timer = setTimeout(() => { coordinatorRequests.delete(request); resolve(undefined); }, Math.max(0, deadline - Date.now()));
            coordinatorRequests.set(request, value => { clearTimeout(timer); coordinatorRequests.delete(request); resolve(value); });
            coordinatorChannel?.postMessage({ type: "take", identity, request, deadline });
          });
          if (transfer === undefined) return false; // 무응답은 앞 요청의 인수 여부를 알 수 없어 다시 묻지 않는다.
        } else transfer = { account: identity.account, states: [], returns: [] };
      }
      if (transfer !== null) break;
      await new Promise(resolve => setTimeout(resolve, Math.min(100, Math.max(0, deadline - Date.now()))));
    }
    if (!transfer || !valid()) return false;
    wholeCoordinatorReady = true; // 복구할 반환에만 쓰기 예외를 열고, 일반 쓰기는 adopting 동안 막는다.
    if (!restoreCoordinator(transfer) || !await findSceneWindows()) return false;
    for (const pending of pendingCoordinatorMemory.splice(0)) receiveCanvasMemory(pending.memory, pending.context, pending.info);
    if (!await confirmCanvasReturns() || identity.account !== getAccountNamespace()) return false;
    if (canvasReturnRead && !await canvasReturnRead()) return false;
    if (identity.account !== getAccountNamespace() || coordinatorLeaving) return false;
    coordinatorEpoch += 1;
    coordinatorChannel?.postMessage({ type: "observe", identity, transfer: coordinatorSnapshot() });
    announceSceneCoordinator();
    adopted = true;
    return true;
  } catch { return false; }
  finally {
    wholeCoordinatorAdopting = wholeCoordinatorReady && !adopted;
    if (wholeCoordinatorReady) {
      for (const pending of pendingCoordinatorMemory.splice(0)) receiveCanvasMemory(pending.memory, pending.context, pending.info);
      notifySceneWindows();
    }
  }
}
let sceneOwnershipChanged: (() => void) | null = null;
const sceneBusy = new Map<string, number>();
function notifySceneWindows(): void {
  sceneWindowSnapshot = [...sceneWindowStates.values()].map(({ context, phase, window, turn }) => ({ context: { ...context }, phase, window, turn }));
  sceneOwnershipChanged?.();
  sceneWindowListeners.forEach(fn => fn());
}
export function subscribeSceneWindows(fn: () => void): () => void {
  sceneWindowListeners.add(fn);
  return () => { sceneWindowListeners.delete(fn); };
}
export const getSceneWindows = (): readonly SceneWindowState[] => sceneWindowSnapshot;
export const useSceneWindows = (): readonly SceneWindowState[] => useSyncExternalStore(subscribeSceneWindows, getSceneWindows);
export function setSceneOwnershipChanged(run: () => void): void { sceneOwnershipChanged = run; }
export function ownsScene(target: SceneTarget): boolean {
  if (canvasRestoring && !flushingWriter || isCanvasFloating() || !sceneDiscoveryReady || sceneWindowsCollecting && !flushingWriter || target.account !== getAccountNamespace() || coordinatorChanging && !flushingWriter
    || isWholeCanvasWindow() && (!isSceneCoordinator() || wholeCoordinatorAdopting)) return false;
  const own = currentSceneWindow();
  if (isSceneWindow()) return !!own && sameTarget(own, target) && sceneChildReady && !sceneChildPreparing;
  return !sceneWindowStates.has(sceneKey(target));
}
export function ownsTabList(account = getAccountNamespace(), _bucket?: string): boolean {
  return !isSceneWindow() && !isCanvasFloating() && !isNotebookWriteHeld(account) && sceneDiscoveryReady && account === getAccountNamespace()
    && !canvasRestoring && !coordinatorChanging && !sceneWindowsCollecting && (!isWholeCanvasWindow() || isSceneCoordinator() && !wholeCoordinatorAdopting);
}
export function sceneOwnershipToken(target: SceneTarget): string {
  const state = sceneWindowStates.get(sceneKey(target));
  const context = currentSceneWindow() ?? (state?.phase === "preparing" ? null : state?.context);
  return context ? JSON.stringify([context.windowId, context.documentId, context.handoffId]) : `main:${coordinatorEpoch}:${sceneOwnershipEpochs.get(sceneKey(target)) ?? 0}`;
}
export function allowsSceneChanges(changes: SceneChanges, handover = false, replay = false, direct = false, unloadRecovery = false): boolean {
  const own = currentSceneWindow();
  const recovery = direct && unloadRecovery && promotingWriter;
  if (canvasRestoring && !handover && !flushingWriter) return false;
  const coordinator = isSceneCoordinator();
  const manages = (account: string) => ownsTabList(account) || (handover && coordinator && account === getAccountNamespace())
    || ((replay || direct) && !isCanvasWindow() && (!canvasFollower || recovery) && !canvasFloating && sceneDiscoveryReady && account === getAccountNamespace());
  const owns = (target: SceneTarget) => ownsScene(target) || ((replay || direct) && (!canvasFollower || recovery) && !canvasFloating && sceneDiscoveryReady && target.account === getAccountNamespace()
    && (!isWholeCanvasWindow() || isSceneCoordinator() && !wholeCoordinatorAdopting)
    && (own ? replay && sameTarget(own, target) : !sceneWindowStates.has(sceneKey(target)) || (replay && sceneWindowStates.get(sceneKey(target))?.phase === "preparing")))
    || handover && coordinator && target.account === getAccountNamespace();
  const administrative = [...changes.created, ...changes.removed];
  const legacy = (bucket: string) => !bucket.includes("::") && !isCanvasWindow() && !canvasFollower && !canvasFloating && sceneDiscoveryReady;
  if (administrative.some(target => !legacy(target.bucket) && (!manages(target.account) || !owns(target)))) return false;
  if ([...changes.orders, ...changes.buckets].some(bucket => !legacy(bucket) && !manages(bucket.split("::")[0]))) return false;
  return changes.changed.every(({ target, before, after }) => {
    if (handover && coordinator && target.account === getAccountNamespace()) return true; // 보낸 문맥·세대는 adoptCanvasSceneWrites가 양쪽 재생에서 검사한다.
    if (!owns(target)) return false;
    return !isSceneWindow() || (before.name === after.name && JSON.stringify(before.workspace) === JSON.stringify(after.workspace)
      && JSON.stringify(before.tabFolder) === JSON.stringify(after.tabFolder) && JSON.stringify(before.pageOf) === JSON.stringify(after.pageOf)
      && before.trashedAt === after.trashedAt && before.trashBatch === after.trashBatch && before.trashRoot === after.trashRoot);
  });
}
export function acceptsSceneHandover(context: SceneWindowContext): boolean {
  const state = sceneWindowStates.get(sceneKey(context));
  return isSceneCoordinator() && context.account === getAccountNamespace() && !!state && sameContext(state.context, context);
}
/** 한 번 접수한 작업은 완료될 때까지 씬 이동을 막는다. 잘못된 창에서는 접수하지 않는다. */
export function beginSceneWork(target: SceneTarget): (() => void) | null {
  if (!ownsScene(target)) { bringSceneForward(target); return null; }
  const key = sceneKey(target);
  sceneBusy.set(key, (sceneBusy.get(key) ?? 0) + 1);
  let done = false;
  return () => { if (done) return; done = true; const left = (sceneBusy.get(key) ?? 1) - 1; if (left) sceneBusy.set(key, left); else sceneBusy.delete(key); };
}
export function bringSceneForward(target: SceneTarget): void {
  let state = sceneWindowStates.get(sceneKey(target));
  if (!state || target.account !== getAccountNamespace() || state.phase === "preparing" || !isSceneCoordinator()) return;
  if (!state.window || state.window.closed) {
    state.window = undefined;
    try {
      const found = window.open("", sceneWindowName(target)); // 빈 URL은 살아 있는 창을 다시 읽지 않는다.
      if (found?.location.href === "about:blank") found.close();
      else if (found) {
        const url = new URL(found.location.href);
        if (url.origin === window.location.origin && url.searchParams.get("account") === target.account
          && url.searchParams.get("bucket") === target.bucket && url.searchParams.get("scene") === target.sceneId) {
          const context: unknown = JSON.parse(found.sessionStorage.getItem(SCENE_CONTEXT_KEY) ?? "null");
          if (state.context.windowId === "unknown" && validSceneContext(context) && sameTarget(context, target)
            && url.searchParams.get("windowId") === context.windowId && url.searchParams.get("handoffId") === context.handoffId) state = registerSceneWindow(context, found);
          else if (url.searchParams.get("windowId") === state.context.windowId && url.searchParams.get("handoffId") === state.context.handoffId) state.window = found;
        }
      }
    } catch { /* 창 참조 복구가 막히면 채널·확인된 제목으로 요청한다. */ }
  }
  if (state.context.windowId === "unknown") return;
  try { if (!state.window?.closed) state.window?.focus(); } catch { /* 닫히는 창 */ }
  if (state?.window) raiseWindows([state.window]);
  else {
    ensureSceneChannel()?.postMessage({ type: "focus", context: state.context });
    const title = sceneTitleForTarget(target);
    if (title) raiseWindows([], [title]);
  }
}
let sceneChildReady = false;
let sceneChildPreparing = false;
let activeScenePrepare: string | null = null;
let activeWholePrepare: string | null = null;
const sceneRequests = new Map<string, (message: SceneWindowMessage) => void>();
const sceneReadyReplies = new Set<string>();
let pendingSceneReady: { context: SceneWindowContext; request: string; deadline: number } | null = null;
interface SceneWindowMessage {
  type: string;
  context?: SceneWindowContext;
  request?: string;
  deadline?: number;
  ok?: boolean;
  memory?: Record<string, unknown>;
  info?: CanvasReturn;
}
function ensureSceneChannel(): BroadcastChannel | null {
  if (sceneChannel || typeof BroadcastChannel === "undefined") return sceneChannel;
  sceneChannel = new BroadcastChannel(SCENE_CHANNEL);
  sceneChannel.onmessage = event => {
    const message = event.data as SceneWindowMessage;
    if (!message || typeof message.type !== "string") return;
    const responseKey = message.request && message.context ? sceneRequestKey(message.request, message.context) : "";
    if (sceneRequests.has(responseKey)) { sceneRequests.get(responseKey)!(message); return; }
    const own = currentSceneWindow();
    if (message.type === "ping") {
      if (own && sceneChildReady) sceneChannel?.postMessage({ type: "open", context: own });
      return;
    }
    if (!validSceneContext(message.context) || message.context.account !== getAccountNamespace()) return;
    const context = message.context;
    if (own) {
      if (!sameContext(own, context)) return;
      if (message.type === "focus") window.focus();
      if (message.type === "settle" && message.request && message.deadline) {
        const { request, deadline } = message;
        void confirmCanvasReturns(context).then(ok => {
          if (context.account === getAccountNamespace() && Date.now() < deadline) sceneChannel?.postMessage({ type: "settled", context, request, ok });
        });
      }
      if (message.type === "prepare" && message.request && message.deadline) {
        const request = message.request;
        void prepareSceneChild(context, request, message.deadline).then(ok => {
          if (activeScenePrepare !== request || Date.now() >= message.deadline!) return;
          sceneChannel?.postMessage({ type: "prepared", context, request, ok });
          if (ok) window.close();
        });
      }
      if (message.type === "cancel" && activeScenePrepare === message.request) cancelScenePrepare(message.request!);
      return;
    }
    if (message.type === "ready") {
      if (isSceneCoordinator() && !coordinatorChanging && !wholeCoordinatorAdopting && message.request && message.deadline && Date.now() < message.deadline && !sceneReadyReplies.has(message.request)) {
        const request = message.request;
        sceneReadyReplies.add(request);
        setTimeout(() => sceneReadyReplies.delete(request), Math.max(0, message.deadline - Date.now()));
        const epoch = coordinatorEpoch;
        void acceptSceneReady(context).then(ok => {
          if (isSceneCoordinator() && epoch === coordinatorEpoch && context.account === getAccountNamespace()) sceneChannel?.postMessage({ type: "ready-result", context, request, ok });
        });
      }
      return;
    }
    const state = sceneWindowStates.get(sceneKey(context));
    if (message.type === "open") {
      // 문서 교체는 잠금을 얻은 ready 요청에서만 한다. 늦게 온 옛 open은 새 문서를 덮지 않는다.
      if (!state || state.context.windowId === "unknown") {
        void canvasLocks()?.query().then(snapshot => {
          if (context.account === getAccountNamespace() && snapshot.held?.some(lock => lock.name === sceneWindowLock(context)) && (!sceneWindowStates.get(sceneKey(context)) || sceneWindowStates.get(sceneKey(context)) === state)) registerSceneWindow(context);
        }).catch(() => {});
      }
      else if (sameContext(state.context, context)) { state.phase = "open"; notifySceneWindows(); }
    } else if (message.type === "memory" && message.memory) {
      const memory = message.memory;
      if (wholeCoordinatorAdopting && !wholeCoordinatorReady) { pendingCoordinatorMemory.push({ memory, context, info: message.info }); return; }
      if (!isSceneCoordinator()) {
        if (profileWriter && !coordinatorLeaving && (!message.info || !confirmedCoordinatorReturns.delete(JSON.stringify([message.info.account, message.info.id]))))
          pendingCoordinatorMemory.push({ memory, context, info: message.info });
        return;
      }
      if (!state) return;
      const load = () => receiveCanvasMemory(memory, context, message.info);
      if (sameContext(state.context, context)) load();
      else if (state.context.windowId === "unknown") {
        void canvasLocks()?.query().then(snapshot => {
          if (sceneWindowStates.get(sceneKey(context)) !== state) return;
          if (snapshot.held?.some(lock => lock.name === sceneWindowLock(context))) load(); // 문서를 검증할 수 없으면 sceneWrites만 보존 사본으로 받는다.
          else { const ended = registerSceneWindow(context); load(); waitSceneReturn(ended); }
        }).catch(() => {});
      }
    } else if (message.type === "closed" && state && sameContext(state.context, context)) waitSceneReturn(state);
  };
  return sceneChannel;
}
function registerSceneWindow(context: SceneWindowContext, child?: Window): SceneWindowState {
  const key = sceneKey(context), previous = sceneWindowStates.get(key);
  previous?.watch?.abort();
  const state: SceneWindowState = { context, phase: "open", window: child ?? previous?.window, turn: (previous?.turn ?? 0) + 1 };
  sceneWindowStates.set(key, state);
  if (isSceneCoordinator() && context.windowId !== "unknown" && (!previous || previous.context.windowId === "unknown"
    || previous.context.handoffId !== context.handoffId)) eachMemoryPart(part => part.begin?.(context));
  if (context.handoffId !== "unknown") {
    try { sessionStorage.setItem(`${HANDOFF_KEY}:${key}`, context.handoffId); } catch { /* 기록을 확인할 수 없으면 인계를 채택하지 않는다 */ }
  }
  notifySceneWindows();
  watchSceneWindow(state);
  return state;
}
function watchSceneWindow(state: SceneWindowState): void {
  const locks = canvasLocks();
  if (!locks || state.watch) return;
  const abort = new AbortController();
  state.watch = abort;
  void locks.request(sceneWindowLock(state.context), { signal: abort.signal }, () => {
    if (sceneWindowStates.get(sceneKey(state.context)) === state) { state.watch = undefined; waitSceneReturn(state); }
  }).catch(() => {});
}
function waitSceneReturn(state: SceneWindowState): void {
  if (state.pendingReady) return;
  const key = sceneKey(state.context), turn = ++state.turn, epoch = canvasTaskEpoch;
  const current = () => state.context.account === getAccountNamespace() && epoch === canvasTaskEpoch && sceneWindowStates.get(key) === state && state.turn === turn;
  state.phase = "returning";
  notifySceneWindows();
  void (async () => {
    await new Promise(resolve => setTimeout(resolve, RELOAD_GRACE_MS));
    for (let wait = RETURN_RETRY_MS; current(); wait = Math.min(wait * 2, RETURN_RETRY_MAX_MS)) {
      try {
        const locks = canvasLocks();
        if (!locks) return;
        const held = (await locks.query()).held?.some(lock => lock.name === sceneWindowLock(state.context));
        if (!current()) return;
        if (held) { state.phase = "open"; watchSceneWindow(state); notifySceneWindows(); return; }
        if (isSceneCoordinator() && !await confirmCanvasReturns(state.context)) throw new Error("scene return unsettled");
        if (canvasReturnRead && !await canvasReturnRead()) throw new Error("scene reread failed");
        if (!current()) return;
        state.watch?.abort();
        sceneWindowStates.delete(key);
        sceneOwnershipEpochs.set(key, (sceneOwnershipEpochs.get(key) ?? 0) + 1);
        notifySceneWindows();
        return;
      } catch { /* 읽기 성공 뒤에만 소유권을 돌려준다 */ }
      await new Promise(resolve => setTimeout(resolve, wait));
    }
  })();
}
export async function findSceneWindows(): Promise<boolean> {
  if (isSceneWindow()) return true;
  const account = getAccountNamespace(), turn = ++discoveryTurn, epoch = canvasTaskEpoch;
  sceneDiscoveryReady = false;
  for (const [key, state] of sceneWindowStates) if (state.context.account !== getAccountNamespace()) {
    state.watch?.abort(); state.turn += 1; sceneWindowStates.delete(key);
  }
  ensureSceneChannel();
  try {
    const locks = canvasLocks();
    if (!locks) { sceneDiscoveryReady = true; return true; }
    const held = (await locks.query()).held ?? [];
    if (account !== getAccountNamespace() || turn !== discoveryTurn || epoch !== canvasTaskEpoch) return false;
    const keys = new Set<string>();
    for (const lock of held) {
      if (!lock.name?.startsWith(SCENE_LOCK_PREFIX)) continue;
      const [account, bucket, sceneId] = JSON.parse(lock.name.slice(SCENE_LOCK_PREFIX.length)) as string[];
      if (account !== getAccountNamespace()) continue;
      const target = { account, bucket, sceneId }, key = sceneKey(target);
      keys.add(key);
      if (!sceneWindowStates.has(key)) registerSceneWindow({ ...target, windowId: "unknown", documentId: "unknown", handoffId: "unknown" });
    }
    for (const [key, state] of sceneWindowStates) if (!keys.has(key) && state.phase !== "preparing") waitSceneReturn(state);
    sceneDiscoveryReady = true;
    ensureSceneChannel()?.postMessage({ type: "ping" });
    notifySceneWindows();
    return true;
  } catch { if (turn === discoveryTurn) notifySceneWindows(); return false; }
}
async function acceptSceneReady(context: SceneWindowContext): Promise<boolean> {
  if (!isSceneCoordinator()) {
    try { return await coordinatorPort()?.ready?.(context) ?? false; } catch { return false; }
  }
  if (context.account !== getAccountNamespace() || coordinatorChanging || wholeCoordinatorAdopting || sceneWindowsCollecting) return false;
  const state = sceneWindowStates.get(sceneKey(context));
  const latest = state?.pendingReady ?? state?.context;
  if (latest && latest.windowId !== "unknown" && (latest.windowId !== context.windowId || latest.handoffId !== context.handoffId)) return false;
  if (latest && latest.documentId !== context.documentId && (context.documentSequence ?? 0) <= (latest.documentSequence ?? 0)) return false;
  const generation = sceneLeaseGeneration(context.bucket), epoch = coordinatorEpoch, task = canvasTaskEpoch;
  // 옛 소유 문맥은 유지하고, 앞서 시작한 복귀 읽기만 무효화한다.
  if (state) { state.pendingReady = context; state.turn += 1; }
  try {
    const saved = await ((window as unknown as Record<string, CanvasMemoryPort>)[MEMORY_PORT]?.settled(context) ?? Promise.resolve(false));
    if (!saved || sceneWindowStates.get(sceneKey(context)) !== state || (state && state.pendingReady !== context) || generation !== sceneLeaseGeneration(context.bucket)
      || !isSceneCoordinator() || epoch !== coordinatorEpoch || task !== canvasTaskEpoch || sceneWindowsCollecting || context.account !== getAccountNamespace()) return false;
    registerSceneWindow(context);
    return true;
  } catch { return false; }
  finally {
    if (state && sceneWindowStates.get(sceneKey(context)) === state && state.pendingReady === context) {
      delete state.pendingReady;
      waitSceneReturn(state);
    }
  }
}
export async function openSceneWindow(target: SceneTarget, handoff?: (context: SceneWindowContext) => CanvasHandoff, rect?: WindowRect): Promise<SceneWindowOpenResult> {
  if (isSceneWindow() || isWholeCanvasWindow() && !isSceneCoordinator()) return { ok: false, reason: "unavailable" };
  if (target.bucket.split("::")[0] !== target.account) return { ok: false, reason: "unavailable" };
  if (!canFloatCanvas() || !sceneDiscoveryReady || sceneWindowsCollecting || !ownsTabList(target.account, target.bucket)) return { ok: false, reason: "unavailable" };
  if (sceneWindowStates.has(sceneKey(target))) { bringSceneForward(target); return { ok: false, reason: "elsewhere" }; }
  if (sceneBusy.has(sceneKey(target))) return { ok: false, reason: "busy" };
  if (!readWorkingBucket(target.bucket).some(scene => scene.id === target.sceneId)) return { ok: false, reason: "unavailable" };
  flushCanvasMemoryReturn();
  if (sceneBusy.has(sceneKey(target))) return { ok: false, reason: "busy" };
  const generation = sceneLeaseGeneration(target.bucket);
  const context: SceneWindowContext = { ...target, windowId: nonce(), documentId: nonce(), handoffId: nonce() };
  const state: SceneWindowState = { context, phase: "preparing", turn: 0 };
  sceneWindowStates.set(sceneKey(target), state);
  // 준비 표시는 새 입력을 막되, 이미 접수한 연산의 소유 회차는 바꾸지 않는다.
  sceneWindowSnapshot = [...sceneWindowStates.values()].map(({ context, phase, window, turn }) => ({ context: { ...context }, phase, window, turn }));
  sceneWindowListeners.forEach(fn => fn());
  let child: Window | null = null;
  let navigated = false;
  try {
    const placement = rect && isWindowRect(rect) ? rect : savedRect(EMBED_MODES.canvas);
    const ask = placement && offThisScreen(placement) ? askScreens() : null;
    child = window.open("about:blank", sceneWindowName(target), windowFeatures(EMBED_MODES.canvas, placement));
    const reserved = child;
    if (ask && placement) void ask.then(() => { if (reserved && !reserved.closed) reserved.moveTo(placement.left, placement.top); }).catch(() => {});
    if (!child) return { ok: false, reason: "blocked" };
    const port = (window as unknown as Record<string, CanvasMemoryPort>)[MEMORY_PORT];
    if (!port || !await port.settled(context) || child.closed) return { ok: false, reason: "save" };
    if (!ownsTabList(target.account, target.bucket) || generation !== sceneLeaseGeneration(target.bucket)) return { ok: false, reason: "save" };
    beginCanvasHandoff(context);
    child.sessionStorage.setItem(SCENE_CONTEXT_KEY, JSON.stringify({ ...context, documentSequence: 0 }));
    if (generation !== undefined) {
      if (generation === null) child.sessionStorage.removeItem("mvhub.sceneLeaseGeneration");
      else child.sessionStorage.setItem("mvhub.sceneLeaseGeneration", generation);
    }
    if (handoff) leaveCanvasHandoff(handoff(context), context);
    const query = new URLSearchParams({ embed: EMBED_MODES.canvas, account: target.account, bucket: target.bucket, scene: target.sceneId, windowId: context.windowId, handoffId: context.handoffId });
    state.window = child;
    ensureSceneChannel();
    child.location.href = `/?${query}`;
    navigated = true;
    state.phase = "open";
    notifySceneWindows();
    followAppFocus(child);
    return { ok: true, context: { ...context } };
  } catch { return { ok: false, reason: "unavailable" }; }
  finally {
    if (!navigated) {
      child?.close();
      if (sceneWindowStates.get(sceneKey(target)) === state) sceneWindowStates.delete(sceneKey(target));
      notifySceneWindows();
    }
  }
}
export async function claimSceneWindow(): Promise<boolean> {
  const context = currentSceneWindow(), locks = canvasLocks();
  if (!context || !locks) return false;
  ensureSceneChannel();
  const claimed = await new Promise<boolean>(resolve => {
    const abort = new AbortController(), timer = setTimeout(() => abort.abort(), CLAIM_WAIT_MS);
    void locks.request(sceneWindowLock(context), { signal: abort.signal }, () => {
      clearTimeout(timer); rememberLockClient(sceneWindowLock(context)); resolve(true); return new Promise<void>(() => {});
    }).catch(() => { clearTimeout(timer); resolve(false); });
  });
  if (!claimed) return false;
  let writerPresent: boolean;
  try { writerPresent = !!(await locks.query()).held?.some(lock => lock.name === WRITER_LOCK || lock.name === CANVAS_LOCK); } catch { return false; }
  let ok = !writerPresent;
  if (writerPresent) {
    const deadline = Date.now() + OPENER_SETTLE_WAIT_MS;
    const port = openerPort();
    // 옛 조정 문서의 약속이 끝나지 않아도 현재 담당자에게 채널로 확인할 시간을 남긴다.
    if (port?.ready) ok = await beforeDeadline(port.ready(context).catch(() => false), Math.min(deadline, Date.now() + CLAIM_WAIT_MS));
    if (!ok && Date.now() < deadline) ok = await requestSceneMessage("ready", context, deadline - Date.now());
  }
  if (!ok) return false;
  sceneChildReady = true;
  return true;
}
const sceneRequestKey = (request: string, context: SceneWindowContext) => `${request}:${sceneKey(context)}`;
function requestSceneMessage(type: string, context: SceneWindowContext, timeout: number, request = nonce()): Promise<boolean> {
  const deadline = Date.now() + timeout;
  const key = sceneRequestKey(request, context);
  if (type === "ready") pendingSceneReady = { context, request, deadline };
  return new Promise(resolve => {
    const clearReady = () => { if (pendingSceneReady?.request === request) pendingSceneReady = null; };
    const timer = setTimeout(() => { sceneRequests.delete(key); clearReady(); resolve(false); }, timeout);
    sceneRequests.set(key, message => {
      if (context.account !== getAccountNamespace() || !message.context || !sameContext(message.context, context) || Date.now() >= deadline) return;
      clearTimeout(timer); sceneRequests.delete(key); clearReady(); resolve(message.ok === true);
    });
    ensureSceneChannel()?.postMessage({ type, context, request, deadline });
  });
}
async function prepareSceneChild(context: SceneWindowContext, request: string, deadline: number): Promise<boolean> {
  const own = currentSceneWindow();
  if (!own || !sameContext(own, context) || Date.now() >= deadline || activeScenePrepare || sceneBusy.has(sceneKey(context))) return false;
  activeScenePrepare = request;
  const epoch = canvasTaskEpoch;
  flushWriterInput(flushCanvasMemoryReturn);
  sceneChildPreparing = true;
  const port = (window as unknown as Record<string, CanvasMemoryPort>)[MEMORY_PORT];
  const ok = await port?.settled(context).catch(() => false);
  return !!ok && !coordinatorLeaving && epoch === canvasTaskEpoch && context.account === getAccountNamespace() && activeScenePrepare === request && Date.now() < deadline;
}
function cancelScenePrepare(request: string): void {
  if (activeScenePrepare !== request) return;
  activeScenePrepare = null;
  sceneChildPreparing = false;
  notifySceneWindows();
}
export async function requestSceneAttach(target: SceneTarget, timeoutMs = 4500): Promise<boolean> {
  const state = sceneWindowStates.get(sceneKey(target));
  if (!isSceneCoordinator() || coordinatorChanging || !state || state.phase !== "open" || state.context.windowId === "unknown") return false;
  return collectSceneWindow(state, nonce(), Date.now() + timeoutMs);
}
async function collectSceneWindow(state: SceneWindowState, request: string, deadline: number): Promise<boolean> {
  const context = state.context, target = context;
  try {
    const port = state.window && (state.window as unknown as Record<string, CanvasMemoryPort>)[MEMORY_PORT];
    const ready = await beforeDeadline(port?.prepare ? port.prepare(context, request, deadline) : requestSceneMessage("prepare", context, Math.max(0, deadline - Date.now()), request), deadline);
    const current = sceneWindowStates.get(sceneKey(target));
    if (!ready || context.account !== getAccountNamespace() || Date.now() >= deadline || !current || !sameContext(current.context, context)) return false;
    if (state.window && (state.window as unknown as Record<string, CanvasMemoryPort>)[MEMORY_PORT] !== port) return false;
    state.window?.close();
    waitSceneReturn(sceneWindowStates.get(sceneKey(target))!);
    while (sceneWindowStates.has(sceneKey(target)) && context.account === getAccountNamespace() && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 20));
    return context.account === getAccountNamespace() && !sceneWindowStates.has(sceneKey(target));
  } catch { return false; }
  finally {
    try { (state.window as unknown as Record<string, CanvasMemoryPort> | undefined)?.[MEMORY_PORT]?.cancel?.(request); } catch { /* 닫혔다 */ }
    ensureSceneChannel()?.postMessage({ type: "cancel", context, request });
  }
}
async function beforeDeadline<T>(work: Promise<T>, deadline: number): Promise<T | false> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try { return await Promise.race([work, new Promise<false>(resolve => { timer = setTimeout(() => resolve(false), Math.max(0, deadline - Date.now())); })]); }
  finally { clearTimeout(timer); }
}

// 창 메모리에만 있는 캔버스 상태(되돌리기 기록·복사한 노드)를 메인 창 ↔ 캔버스 창이 주고받는다(Jay 2026-10-30 "원래 캔버스처럼",
// docs/status/캔버스_두창_함께쓰기_2026-10-30.md). 캔버스 창이 켜질 때 자기를 연 창(window.opener)의 손잡이로 받아 오고, 닫히거나 새로 고칠 때
// 돌려준다 — 여는 창이 하나로 정해져 답이 갈리지 않고, 닫는 순간에도 동기 호출이라 유실이 없다. 각 저장소가 이름을 붙여 등록한다.
export interface CanvasMemoryPart {
  canTransferCoordinator?: () => boolean;
  saveCoordinator?: () => unknown;
  loadCoordinator?: (value: unknown) => void;
  acceptedCoordinator?: () => void;
  save: (context?: SceneWindowContext) => unknown;
  load: (value: unknown, context?: SceneWindowContext) => boolean | void; // true = 받아서 이제 이 창의 책임이다(durable 칸)
  flush?: () => void; // 내보내기 전에 열린 화면의 값을 저장소에 남긴다(열린 보드의 되돌리기 기록)
  begin?: (context?: SceneWindowContext) => void; // 이 창이 캔버스 창을 새로 열 때(인계 시작) — 돌려받을 때 견줄 기준을 잡는다
  durable?: boolean; // 받는 창이 끝까지 써야 하는 칸 — 받는 창이 닫히는 중이거나 보내는 문서가 돌아올 수 있으면 넘기지 않는다
  accepted?: (context?: SceneWindowContext) => void; // 보낸 쪽 — 받는 창이 true 로 답했다
}
type CanvasMemoryPort = {
  freezeWriter?: (request: string, deadline: number) => Promise<WriterTargets | null>;
  takeCoordinator?: (identity: CoordinatorIdentity, child?: Window, deadline?: number) => Promise<CoordinatorTransfer | null | undefined>;
  cancel?: (request: string) => void;
  ready?: (context: SceneWindowContext) => Promise<boolean>;
  prepare?: (context?: SceneWindowContext, request?: string, deadline?: number) => Promise<boolean>;
  save: (context?: SceneWindowContext) => Record<string, unknown>;
  load: (memory: Record<string, unknown>, context?: SceneWindowContext, info?: CanvasReturn) => string[] | void;
  settled: (context?: SceneWindowContext) => Promise<boolean>;
};
const MEMORY_PORT = "__mvhubCanvasMemory";
const memoryParts = new Map<string, CanvasMemoryPart>();
const coordinatorPartMemory = new Map<string, unknown>();
let openerMemory: Record<string, unknown> | null = null;
const beforeMemoryReturn = new Set<() => void>();

/** 캔버스 창 — 값을 돌려주기 전에 부를 확정(열린 보드의 끌기·밀린 입력). pagehide 듣기는 등록 순서대로 돌아 돌려주기가 보드의 듣기보다 먼저다. */
export function onCanvasMemoryReturn(settle: () => void): () => void {
  beforeMemoryReturn.add(settle);
  return () => {
    beforeMemoryReturn.delete(settle);
  };
}

/** 허브 넘기기도 닫기와 같은 순서로 진행 중 끌기와 밀린 입력을 확정한다. */
export function flushCanvasMemoryReturn(): void {
  beforeMemoryReturn.forEach((settle) => settle());
}

// 인계 번호 — 메인 창이 캔버스 창을 새로 열 때마다 정한다. sessionStorage 라 메인 창을 새로 고쳐도 남고, 새 창은 열 때 복사본을 받아
//  같은 번호를 본다. 돌려받은 기록은 이 번호가 맞을 때만 들인다(sceneUndoStore.adoptSceneHistory).
const HANDOFF_KEY = "mvhub.canvasMemoryHandoff";
export function canvasHandoffId(context?: SceneWindowContext | SceneTarget): string | null {
  const own = currentSceneWindow();
  if (own && (!context || sameTarget(own, context))) return own.handoffId;
  try {
    return sessionStorage.getItem(context ? `${HANDOFF_KEY}:${sceneKey(context)}` : HANDOFF_KEY);
  } catch {
    return null;
  }
}
function beginCanvasHandoff(context?: SceneWindowContext): void {
  try {
    sessionStorage.setItem(context ? `${HANDOFF_KEY}:${sceneKey(context)}` : HANDOFF_KEY, context?.handoffId ?? nonce());
  } catch {
    /* sessionStorage 를 못 쓰면 번호 없이(null) 맞춰 본다 */
  }
  memoryParts.forEach((part) => part.begin?.(context));
}

function deliverOpenerMemory(name: string, part: CanvasMemoryPart): void {
  if (!openerMemory || !(name in openerMemory)) return;
  const handed = openerMemory[name];
  delete openerMemory[name];
  part.load(handed, currentSceneWindow() ?? undefined);
}

export function registerCanvasMemory(name: string, part: CanvasMemoryPart): void {
  memoryParts.set(name, part);
  if (isSceneCoordinator()) for (const state of sceneWindowStates.values()) part.begin?.(state.context);
  if (coordinatorPartMemory.has(name) && part.loadCoordinator) {
    part.loadCoordinator(structuredClone(coordinatorPartMemory.get(name)));
    coordinatorPartMemory.delete(name);
  }
  deliverOpenerMemory(name, part);
  replaySceneMemories(name);
}

// 칸마다 따로 — 한 칸이 던져도 나머지(특히 씬 변경)는 넘어가야 한다
function eachMemoryPart(run: (part: CanvasMemoryPart, name: string) => void): void {
  memoryParts.forEach((part, name) => {
    try {
      run(part, name);
    } catch {
      /* 이 칸만 빠진다 */
    }
  });
}

function saveCanvasMemory(context?: SceneWindowContext): Record<string, unknown> {
  eachMemoryPart((part) => part.flush?.());
  const memory: Record<string, unknown> = {};
  eachMemoryPart((part, name) => {
    memory[name] = part.save(context);
  });
  if (!context && isSceneCoordinator()) memory[COORDINATOR_MEMORY] = coordinatorSnapshot();
  return memory;
}

function replaySceneMemories(name?: string): void {
  for (const receipt of returnReceipts.values()) {
    if (!receipt.context || !acceptsSceneHandover(receipt.context)) continue;
    eachMemoryPart((part, key) => {
      if (!part.durable && (!name || key === name) && key in receipt.memory) part.load(structuredClone(receipt.memory[key]), receipt.context);
    });
  }
}

function receiveWholeReturn(memory: Record<string, unknown>, identity: CoordinatorIdentity, info: CanvasReturn, leaving = false): string[] {
  if (coordinatorRole !== "main" || !profileWriter || identity.account !== getAccountNamespace()
    || remoteCoordinator && remoteCoordinator.documentId !== "unknown" && remoteCoordinator.documentId !== identity.documentId) return [];
  if (leaving) return isSceneCoordinator() ? receiveCanvasMemory(memory, undefined, undefined, true) : [];
  const previous = returnReceipts.get(info.id);
  if (previous?.transferred) return [...previous.taken, COORDINATOR_MEMORY];
  endedCoordinatorDocuments.add(identity.documentId);
  coordinatorProbe = null;
  remoteCoordinator = null;
  confirmedCoordinatorReturns.clear();
  temporaryCoordinator = true;
  coordinatorChanging = false;
  coordinatorEpoch += 1;
  const transfer = memory[COORDINATOR_MEMORY] as CoordinatorTransfer | undefined;
  if (transfer && !restoreCoordinator(transfer)) return [];
  const taken = receiveCanvasMemory(memory, undefined, { ...info, coordinator: undefined }, leaving);
  const hasWrites = Array.isArray(memory.sceneWrites) && memory.sceneWrites.length > 0;
  if (transfer && (!hasWrites || taken.includes("sceneWrites"))) {
    const receipt = returnReceipts.get(info.id) ?? { info: { ...info, coordinator: undefined }, memory: {}, taken: [], confirmed: true };
    receipt.transferred = true;
    returnReceipts.set(info.id, receipt);
    taken.push(COORDINATOR_MEMORY);
  }
  for (const pending of pendingCoordinatorMemory.splice(0)) receiveCanvasMemory(pending.memory, pending.context, pending.info);
  replaySceneMemories();
  announceSceneCoordinator();
  waitCanvasReturn();
  return taken;
}

function receiveCanvasMemory(memory: Record<string, unknown>, context?: SceneWindowContext, info?: CanvasReturn, leaving = false): string[] {
  if (info && (typeof info.id !== "string" || !info.id || info.account !== getAccountNamespace())) return [];
  if (context && (!validSceneContext(context) || context.account !== getAccountNamespace())) return [];
  if (info?.coordinator) return receiveWholeReturn(memory, info.coordinator, info, leaving);
  if (coordinatorRole === "scene" || canvasFollower) return [];
  if (!isSceneCoordinator()) {
    if (wholeCoordinatorAdopting && context) pendingCoordinatorMemory.push({ memory: structuredClone(memory), context, info });
    // 식별된 창 반환은 담당자에게만 간다. 기존의 화면 메모리 주입은 저장 접수 없이 유지한다.
    if (!context && !info && !remoteCoordinator && coordinatorRole === "main") {
      eachMemoryPart((part, name) => { if (!part.durable && name in memory) part.load(structuredClone(memory[name])); });
      return [];
    }
    try { return coordinatorPort()?.load(memory, context, info) ?? []; } catch { return []; }
  }
  const previous = info && returnReceipts.get(info.id);
  if (previous) return [...previous.taken];
  const taken: string[] = [];
  const copied = structuredClone(memory);
  delete copied[COORDINATOR_MEMORY];
  eachMemoryPart((part, name) => {
    if (!(name in copied) || leaving && part.durable) return;
    if (context && !acceptsSceneHandover(context) && name !== "sceneWrites") return;
    if (part.load(copied[name], context) === true) taken.push(name);
  });
  const declined = [...memoryParts].some(([name, part]) => part.durable && name in copied && !taken.includes(name)
    && !(name === "sceneWrites" && (copied[name] === null || Array.isArray(copied[name]) && copied[name].length === 0)));
  if (info && !leaving && (taken.length || !declined)) {
    returnReceipts.set(info.id, { info, context, memory: copied, taken: [...taken], confirmed: taken.length === 0 });
    if (!taken.length) announceConfirmedReturns([info.id]);
  }
  return taken;
}

/** 메인 창 — 캔버스 창이 window.opener 로 부를 손잡이를 단다. 받은 값은 이 창의 것으로 복제해 둔다(닫히는 창의 객체를 붙들지 않게). */
export function shareCanvasMemory(settled: (context?: SceneWindowContext) => Promise<boolean> = () => Promise.resolve(true)): void {
  settleReceiver = settled;
  ensureCoordinatorChannel();
  let leaving = false; // 이 창도 닫히는 중 — durable 칸을 받아도 끝까지 쓰지 못한다
  window.addEventListener(APP_EVENTS.accountUpdated, () => {
    confirmedCoordinatorReturns.clear();
    canvasTaskEpoch += 1;
    discoveryTurn += 1;
    collectionTurn += 1;
    restoreTurn += 1;
    coordinatorEpoch += 1;
    cancelWriterPrepare(writerFreeze?.request ?? "");
    sceneWindowsCollecting = false;
  });
  window.addEventListener("pagehide", () => {
    confirmedCoordinatorReturns.clear();
    leaving = true;
    coordinatorLeaving = true;
    canvasTaskEpoch += 1;
    restoreTurn += 1;
    collectionTurn += 1;
    sceneWindowsCollecting = false;
  });
  window.addEventListener("pageshow", event => {
    leaving = false;
    coordinatorLeaving = false;
    if (event.persisted) void restoreCanvasDocument();
  });
  const port: CanvasMemoryPort = {
    freezeWriter: freezeWriterTargets,
    takeCoordinator: transferCoordinator,
    cancel: cancelWriterPrepare,
    ready: acceptSceneReady,
    prepare: async (context, request, deadline) => {
      if (context) return !!request && !!deadline && prepareSceneChild(context, request, deadline);
      if (isSceneWindow() || coordinatorLeaving) return false;
      if (request && isWholeCanvasWindow() && (writerFreeze?.request !== request || writerFreeze.account !== getAccountNamespace())) return false;
      if (sceneBusy.size) return false;
      if (deadline && Date.now() >= deadline) return false;
      activeWholePrepare = request ?? nonce();
      const turn = activeWholePrepare;
      const account = getAccountNamespace(), epoch = canvasTaskEpoch;
      flushWriterInput(flushCanvasMemoryReturn);
      setHubCanvasPaused(true);
      const saved = await confirmCanvasReturns();
      return saved && !coordinatorLeaving && epoch === canvasTaskEpoch && account === getAccountNamespace() && turn === activeWholePrepare && (!deadline || Date.now() < deadline);
    },
    save: context => {
      const own = currentSceneWindow();
      if (isSceneWindow() && (!own || !context || !sameContext(own, context))) return {};
      if (context && context.account !== getAccountNamespace()) return {};
      return saveCanvasMemory(context);
    },
    settled: context => {
      const own = currentSceneWindow();
      if (isSceneWindow() && (!own || !context || !sameContext(own, context))) return Promise.resolve(false);
      return confirmCanvasReturns(context);
    },
    load: (memory, context, info) => receiveCanvasMemory(memory, context, info, leaving),
  };
  (window as unknown as Record<string, CanvasMemoryPort>)[MEMORY_PORT] = port;
}

async function restoreCanvasDocument(wait = RETURN_RETRY_MS): Promise<void> {
  const account = getAccountNamespace(), turn = ++restoreTurn;
  canvasRestoring = true;
  notifySceneWindows();
  const valid = () => account === getAccountNamespace() && turn === restoreTurn && !coordinatorLeaving;
  try {
    const locks = canvasLocks();
    if (!locks) return;
    const held = (await locks.query()).held ?? [];
    if (!valid()) return;
    const own = currentSceneWindow();
    const sameClient = (name: string) => held.find(lock => lock.name === name)?.clientId
      ? held.find(lock => lock.name === name)?.clientId === ownLockClients.get(name) : !ownLockClients.has(name);
    if (own) {
      if (held.some(lock => lock.name === sceneWindowLock(own)) && !sameClient(sceneWindowLock(own))) return;
      if (!held.some(lock => lock.name === sceneWindowLock(own))) {
        sceneChildReady = false;
        if (!await claimSceneWindow()) return;
      } else {
        const ready = await (openerPort()?.ready?.(own) ?? requestSceneMessage("ready", own, CLAIM_WAIT_MS));
        if (!ready) return;
      }
    } else if (isWholeCanvasWindow()) {
      if (held.some(lock => lock.name === CANVAS_LOCK) && !sameClient(CANVAS_LOCK)) return;
      if (!held.some(lock => lock.name === CANVAS_LOCK) && !await claimCanvasWindow()) return;
      if (!isSceneCoordinator() && !await adoptCanvasCoordinator()) return;
      if (!await findSceneWindows()) return;
    } else {
      if (profileWriter && (!held.some(lock => lock.name === WRITER_LOCK) || !sameClient(WRITER_LOCK))) {
        profileWriter = false;
        canvasFollower = true;
        profileWriterListeners.forEach(fn => fn());
        await claimSceneWriter();
      }
      await findFloatingCanvas();
      if (!await findSceneWindows()) return;
    }
    if (!valid() || !await recheckCanvasLease() || !valid() || !await confirmCanvasReturns()
      || canvasReturnRead && !await canvasReturnRead() || !valid()) return;
    canvasRestoring = false;
    notifySceneWindows();
  } catch { /* 확인 실패면 입력을 계속 잠근다. */ }
  finally {
    if (valid() && canvasRestoring) setTimeout(() => {
      if (valid() && canvasRestoring) void restoreCanvasDocument(Math.min(wait * 2, RETURN_RETRY_MAX_MS));
    }, wait);
  }
}

async function freezeWriterTargets(request: string, deadline: number): Promise<WriterTargets | null> {
  if (!isSceneCoordinator() || coordinatorLeaving || writerFreeze || Date.now() >= deadline) return null;
  const account = getAccountNamespace();
  const epoch = canvasTaskEpoch;
  const freeze: WriterFreeze = { request, account, release: beginCanvasCoordinatorHandoff() };
  writerFreeze = freeze;
  freeze.timer = setTimeout(() => cancelWriterPrepare(request), Math.max(0, deadline - Date.now()));
  flushWriterInput(flushCanvasMemoryReturn);
  if (!await findSceneWindows() || writerFreeze !== freeze || account !== getAccountNamespace() || epoch !== canvasTaskEpoch || Date.now() >= deadline) return null;
  return { identity: { account, documentId: coordinatorDocumentId }, states: coordinatorSnapshot().states };
}
function cancelWriterPrepare(request: string): void {
  cancelScenePrepare(request);
  if (activeWholePrepare === request) {
    activeWholePrepare = null;
    const account = getAccountNamespace(), epoch = canvasTaskEpoch, change = coordinatorChangeTurn;
    void recheckCanvasLease().then(ok => {
      if (ok && account === getAccountNamespace() && epoch === canvasTaskEpoch && change === coordinatorChangeTurn && !activeWholePrepare && !coordinatorLeaving) setHubCanvasPaused(false);
    }).catch(() => {});
  }
  if (writerFreeze?.request !== request) return;
  clearTimeout(writerFreeze.timer);
  writerFreeze.release();
  writerFreeze = null;
  // 해제는 입력 허가가 아니다. hubPaused는 현재 임대 신호가 갱신한다.
}
async function requestWriterTargets(request: string, deadline: number): Promise<WriterTargets | null> {
  const port = coordinatorPort();
  if (port?.freezeWriter) return port.freezeWriter(request, deadline);
  const identity = remoteCoordinator;
  if (!identity || identity.documentId === "unknown") return null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await new Promise(resolve => {
      writerRequests.set(request, resolve);
      timer = setTimeout(() => resolve(null), Math.max(0, deadline - Date.now()));
      ensureCoordinatorChannel()?.postMessage({ type: "writer-freeze", identity: { account: getAccountNamespace(), documentId: coordinatorDocumentId }, receiver: identity.documentId, request, deadline });
    });
  } finally { clearTimeout(timer); writerRequests.delete(request); }
}

/** 자동 준비는 창을 유지한다. 명시적 회수는 조정 창을 멈춘 뒤 한 집합·요청·마감으로 거둔다. */
export async function collectCanvasForWriter(timeoutMs: number, collectScenes = true): Promise<boolean> {
  if (sceneWindowsCollecting || isCanvasWindow() || !profileWriter) return false;
  sceneWindowsCollecting = true;
  const deadline = Date.now() + timeoutMs, request = nonce(), account = getAccountNamespace(), turn = ++collectionTurn;
  const valid = () => account === getAccountNamespace() && turn === collectionTurn && Date.now() < deadline;
  let coordinator: CoordinatorIdentity | undefined = remoteCoordinator ?? undefined;
  try {
    if (await beforeDeadline(findFloatingCanvas(), deadline) === false || !valid()) return false;
    // 새 메인의 잠금 조회와 조정 창의 방송 응답은 같은 순간에 끝나지 않는다.
    while (canvasFloating && !temporaryCoordinator && (!remoteCoordinator || remoteCoordinator.documentId === "unknown") && valid()) {
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    if (!valid()) return false;
    coordinator = remoteCoordinator ?? undefined;
    const local = isSceneCoordinator();
    const snapshot = await beforeDeadline(local ? freezeWriterTargets(request, deadline) : requestWriterTargets(request, deadline), deadline);
    if (!snapshot || !valid()) return false;
    if (snapshot.identity.account !== account || snapshot.identity.documentId !== (local ? coordinatorDocumentId : coordinator?.documentId)
      || !Array.isArray(snapshot.states) || snapshot.states.some(state => !validSceneContext(state.context) || state.context.account !== account)) return false;
    coordinator = snapshot.identity;
    for (const saved of snapshot.states) {
      const previous = sceneWindowStates.get(sceneKey(saved.context));
      if (!previous || previous.context.windowId === "unknown") registerSceneWindow(saved.context);
      else if (!sameContext(previous.context, saved.context)) {
        if (previous.context.windowId !== saved.context.windowId || previous.context.handoffId !== saved.context.handoffId
          || (previous.context.documentSequence ?? 0) >= (saved.context.documentSequence ?? 0)) return false;
        registerSceneWindow(saved.context);
      }
      if (saved.phase === "preparing" || saved.pendingReady) return false;
    }
    if (!await findSceneWindows() || !valid()) return false;
    const targets = [...sceneWindowStates.values()].filter(state => state.context.account === account);
    if (targets.some(state => state.context.windowId === "unknown" || state.phase === "preparing" || state.pendingReady)) return false;
    const results = await Promise.all([
      collectScenes ? collectWholeCanvasForWriter(deadline, request, account) : settleWholeCanvasForWriter(deadline, request),
      ...targets.map(state => state.phase === "returning" ? beforeDeadline((async () => {
          while (sceneWindowStates.has(sceneKey(state.context)) && valid()) await new Promise(resolve => setTimeout(resolve, 20));
          return !sceneWindowStates.has(sceneKey(state.context));
        })(), deadline) : collectScenes ? collectSceneWindow(state, request, deadline)
          : beforeDeadline(state.window ? (state.window as unknown as Record<string, CanvasMemoryPort>)[MEMORY_PORT].settled(state.context)
            : requestSceneMessage("settle", state.context, Math.max(0, deadline - Date.now()), request), deadline)),
    ]);
    if (!results.every(Boolean) || !valid() || collectScenes && (sceneWindowStates.size || canvasFloating)) return false;
    return await beforeDeadline(confirmCanvasReturns(), deadline) && valid();
  } catch { return false; }
  finally {
    cancelWriterPrepare(request);
    if (coordinator && coordinator.documentId !== coordinatorDocumentId) {
      try { coordinatorPort()?.cancel?.(request); } catch { /* 닫힌 문서 */ }
      ensureCoordinatorChannel()?.postMessage({ type: "writer-cancel", identity: { account, documentId: coordinatorDocumentId }, receiver: coordinator.documentId, request });
    }
    if (turn === collectionTurn) sceneWindowsCollecting = false;
  }
}
async function settleWholeCanvasForWriter(deadline: number, request: string): Promise<boolean> {
  if (!canvasFloating) return true;
  const port = coordinatorPort();
  if (port) return beforeDeadline(port.settled(), deadline);
  // freeze 응답을 준 현재 조정 문서가 자기 저장도 확인한다.
  return beforeDeadline(requestWholeSettlement(request, deadline), deadline);
}
const wholeSettlements = new Map<string, (identity: CoordinatorIdentity, ok: boolean) => void>();
async function requestWholeSettlement(request: string, deadline: number): Promise<boolean> {
  const identity = remoteCoordinator;
  if (!identity || identity.documentId === "unknown") return false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await new Promise(resolve => {
      wholeSettlements.set(request, (sender, ok) => { if (sender.account === identity.account && sender.documentId === identity.documentId) resolve(ok); });
      timer = setTimeout(() => resolve(false), Math.max(0, deadline - Date.now()));
      ensureCoordinatorChannel()?.postMessage({ type: "writer-settle", identity: { account: getAccountNamespace(), documentId: coordinatorDocumentId }, receiver: identity.documentId, request, deadline });
    });
  } finally { clearTimeout(timer); wholeSettlements.delete(request); }
}
async function collectWholeCanvasForWriter(deadline: number, request: string, account: string): Promise<boolean> {
  if (!canvasFloating) return true;
  const child = openWindows.canvas;
  try {
    const port = child && (child as unknown as Record<string, CanvasMemoryPort>)[MEMORY_PORT];
    if (child && port?.prepare) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      let ready = false;
      try {
        ready = await Promise.race([
          port.prepare(undefined, request, deadline),
          new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(false), Math.max(0, deadline - Date.now())); }),
        ]);
      } finally { clearTimeout(timer); }
      if (!ready || account !== getAccountNamespace() || Date.now() >= deadline || (child as unknown as Record<string, CanvasMemoryPort>)[MEMORY_PORT] !== port) return false;
      child.close();
    } else if (remoteCoordinator && remoteCoordinator.documentId !== "unknown") ensureCoordinatorChannel()?.postMessage({ type: "writer-collect", identity: { account, documentId: coordinatorDocumentId }, receiver: remoteCoordinator.documentId, request, deadline });
    else if (floatingChannel) floatingChannel.postMessage({ type: "writer-collect", request, deadline });
    else return false;
    while (canvasFloating && account === getAccountNamespace() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
    return account === getAccountNamespace() && !canvasFloating;
  } catch { return false; }
  finally { floatingChannel?.postMessage({ type: "writer-collect-cancel", request }); }
}

function openerPort(): CanvasMemoryPort | null {
  try {
    return (window.opener as Record<string, CanvasMemoryPort | undefined> | null)?.[MEMORY_PORT] ?? null;
  } catch {
    return null; // 연 창이 닫혔거나 다른 출처
  }
}

const OPENER_SETTLE_WAIT_MS = 12_000; // 메인 창 쪽 기다림(10초)보다 길게 — 메인 창이 답을 못 할 때만 여기서 끝난다

/**
 * 캔버스 창 — 저장소를 열기 전에 메인 창이 넘겨받은 쓰기가 끝나기를 기다린다. 새로 고친 문서가 그 저장보다 먼저 읽으면 뒤늦은 저장이 새 편집을 덮는다.
 * false = 메인 창이 끝내 확정하지 못했다(이 창이 물러나 메인 창이 돌려받는다). 메인 창이 없거나 답이 없으면 그대로 간다.
 */
export async function openerSceneWritesSettled(): Promise<boolean> {
  const port = openerPort();
  if (!port) return true;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      port.settled(),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(true), OPENER_SETTLE_WAIT_MS);
      }),
    ]);
  } catch {
    return true;
  } finally {
    clearTimeout(timer);
  }
}

function adoptOpenerCanvasMemory(): void {
  try {
    const port = openerPort();
    if (port) openerMemory = structuredClone(port.save(currentSceneWindow() ?? undefined));
  } catch {
    /* 연 창이 없다 — 빈 기록으로 시작한다 */
  }
  memoryParts.forEach((part, name) => deliverOpenerMemory(name, part)); // 이미 등록한 저장소(부팅 모듈이 먼저 불러온 것)도 받는다
}

let ownReturnId: string | undefined;
function returnCanvasMemory(persisted: boolean): void {
  beforeMemoryReturn.forEach((settle) => {
    try {
      settle();
    } catch {
      /* 확정에 실패해도 나머지는 돌려준다 */
    }
  });
  const context = currentSceneWindow() ?? undefined;
  const memory = saveCanvasMemory(context); // 연 창이 없어도 부른다 — 인계 칸에 다시 남기는 칸이 있다
  if (persisted) delete memory[COORDINATOR_MEMORY];
  if (persisted) memoryParts.forEach((part, name) => {
    if (part.durable) delete memory[name]; // 문서가 돌아올 수 있다 — 넘기면 메인 창의 늦은 쓰기가 돌아온 문서의 새 편집을 덮는다
  });
  const generation = sceneLeaseGeneration(context?.bucket ?? `${getAccountNamespace()}::_none`);
  const info: CanvasReturn | undefined = persisted ? undefined : {
    account: getAccountNamespace(), generation,
    id: ownReturnId ??= JSON.stringify([getAccountNamespace(), context?.bucket, context?.sceneId, context?.windowId,
      context?.documentId ?? coordinatorDocumentId, context?.handoffId ?? canvasHandoffId(), generation, nonce()]),
    ...(!context && isWholeCanvasWindow() ? { coordinator: { account: getAccountNamespace(), documentId: coordinatorDocumentId } } : {}),
  };
  let taken: string[] | void = undefined;
  try { taken = openerPort()?.load(memory, context, info); } catch { /* 직접 호출 실패도 채널 시도는 남긴다. */ }
  if (taken) for (const name of taken) {
    if (name === COORDINATOR_MEMORY) {
      markSceneWritesHanded(undefined, "handover");
      eachMemoryPart(part => part.acceptedCoordinator?.());
    }
    else memoryParts.get(name)?.accepted?.(context);
  }
  if (context && !taken?.includes("sceneWrites")) ensureSceneChannel()?.postMessage({ type: "memory", context, memory, info });
  else if (info?.coordinator && (!taken?.includes(COORDINATOR_MEMORY)
    || Array.isArray(memory.sceneWrites) && memory.sceneWrites.length > 0 && !taken?.includes("sceneWrites"))) ensureCoordinatorChannel()?.postMessage({ type: "return", identity: info.coordinator, memory, info });
  if (!persisted && isWholeCanvasWindow()) { wholeCoordinatorReady = false; coordinatorEpoch += 1; }
}

// 창끼리 실시간으로 나누는 작은 상태(Comfy '생성중') — 창마다 자기 몫을 알리고, 닫히면(pagehide) 그 창 몫을 지운다. 새로 등록한 창은 한 번 묻는다.
// pagehide 없이 끝난 창(강제 종료)은 창마다 평생 쥐는 잠금으로 안다 — 받는 창이 그 잠금을 기다리다 얻으면 끝난 것이다. 쥔 뒤에만 알린다: 잠금 요청과
// BroadcastChannel 은 순서가 보장되지 않아, 먼저 알리면 받는 창이 먼저 잡아 살아 있는 창을 끝났다고 본다. 잠금이 없는 주소에서는 지금처럼 pagehide 로만 안다.
const LIVE_CHANNEL = "mvhub-window-live";
const newWindowId = () => `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
let windowId = newWindowId();
export interface WindowLivePart {
  read: () => unknown; // 이 창의 지금 몫
  apply: (sender: string, value: unknown) => void; // 다른 창의 몫 — value 가 undefined 면 그 창이 닫혔다
}
const liveParts = new Map<string, WindowLivePart>();
let liveChannel: BroadcastChannel | null = null;
let liveHeld: Promise<void> = Promise.resolve();
let releaseLive: () => void = () => {};
const heardWindows = new Set<string>(); // 잠금을 기다리는 다른 창
const endedWindows = new Set<string>(); // 끝난 창 — 늦게 닿은 알림으로 표시가 되살아나지 않게
let watchTurn = 0; // 돌아온 문서가 감시를 새로 걸면 바뀐다 — 옛 감시의 늦은 콜백은 무시한다
const liveLock = (id: string) => `mvhub-window-live-${id}`;

function holdLiveLock(): void {
  const locks = canvasLocks();
  if (!locks) return;
  releaseLive();
  const id = windowId;
  // 못 쥐면 알리지 않는다 — 아무도 쥐지 않은 잠금은 받는 창이 곧바로 얻어 살아 있는 창을 끝났다고 본다. 돌아온 문서의 옛 요청은 얻는 대로 놓는다.
  liveHeld = new Promise((held) => {
    void locks.request(liveLock(id), () => (id !== windowId ? undefined : new Promise<void>((release) => {
      releaseLive = release;
      held();
    }))).catch(() => {});
  });
}

function endLiveWindow(sender: string): void {
  endedWindows.add(sender);
  heardWindows.delete(sender);
  liveParts.forEach((each) => each.apply(sender, undefined));
}

function watchLiveWindow(sender: string): void {
  const turn = watchTurn;
  // 요청 실패는 끝이 아니다 — 그 창은 지금처럼 pagehide 로만 안다.
  void canvasLocks()?.request(liveLock(sender), () => {
    if (turn === watchTurn && !endedWindows.has(sender)) endLiveWindow(sender);
  }).catch(() => {});
}

function postLive(name: string, value: unknown): void {
  void liveHeld.then(() => liveChannel?.postMessage({ type: "live", name, sender: windowId, value }));
}

/** 등록하고, 이 창의 몫이 바뀌었을 때 부를 알림 함수를 돌려준다. */
export function shareWindowLive(name: string, part: WindowLivePart): () => void {
  liveParts.set(name, part);
  if (!liveChannel && typeof BroadcastChannel !== "undefined") {
    liveChannel = new BroadcastChannel(LIVE_CHANNEL);
    liveChannel.onmessage = (event) => {
      const message = event.data as { type?: string; name?: string; sender?: string; value?: unknown } | null;
      if (!message?.sender || message.sender === windowId || endedWindows.has(message.sender)) return;
      if (message.type === "ask") liveParts.forEach((each, partName) => postLive(partName, each.read()));
      else if (message.type === "live" && message.name) {
        if (!heardWindows.has(message.sender)) {
          heardWindows.add(message.sender);
          watchLiveWindow(message.sender);
        }
        liveParts.get(message.name)?.apply(message.sender, message.value);
      } else if (message.type === "gone") endLiveWindow(message.sender);
    };
    holdLiveLock();
    window.addEventListener("pagehide", () => liveChannel?.postMessage({ type: "gone", sender: windowId }));
    // 뒤로 가기 저장(bfcache)에서 돌아온 문서 — 떠나며 끝났다고 알렸고 잠금과 감시도 끊겼을 수 있다(브라우저마다 다르다). 새 창으로 다시 시작한다.
    //  아는 창은 답을 기다리지 않고 다시 감시한다 — 멈춘 동안 끝난 창은 답하지 않는다.
    window.addEventListener("pageshow", (event) => {
      if (!event.persisted) return;
      windowId = newWindowId();
      holdLiveLock();
      watchTurn += 1;
      heardWindows.forEach(watchLiveWindow);
      liveChannel?.postMessage({ type: "ask", sender: windowId });
      liveParts.forEach((each, partName) => postLive(partName, each.read()));
    });
  }
  liveChannel?.postMessage({ type: "ask", sender: windowId });
  return () => postLive(name, part.read());
}

// 새로 여는 캔버스 창이 메인 창에서 보던 그대로 시작하게(Jay 2026-10-30, docs/status/캔버스_창_보던값_2026-10-30.md) — 브라우저에 저장되지
// 않는 화면 값만 여는 순간 넘긴다(도구줄·사이드바·씬 등은 이미 저장돼 같다). 캔버스 창이 처음 그릴 때 한 번 읽고 지운다.
export interface CanvasSelection {
  sceneId: string;
  cardIds: string[];
  groupIds: string[];
}
export interface CanvasPromptDraft {
  key: string; // 이 글이 놓일 묶임 — '씬 id:none'
  draft: string; // 글 조각 JSON(인라인 칩 포함), 빈 글이면 ""
}
export interface CanvasHandoff {
  promptVisible: boolean; // Ctrl+K 로 숨긴 프롬프트 창(usePromptDock)
  batchCount: number;
  prompt: SceneModelCfg | null; // 하단에 보이던 종류·모델·옵션(SpotlightPrompt.shownModel)
  promptDraft: CanvasPromptDraft | null; // 카드를 안 고른 캔버스의 프롬프트 글 — 저장되지 않는 값이라 창을 따라다닌다
  selection: CanvasSelection | null; // 고른 카드·그룹(SceneBoard 손잡이의 selection) — Jay 2026-10-30 "선택도 넘긴다"
}
const HANDOFF_TTL_MS = 60_000; // 열다 만 창의 값이 나중에 연 창에 붙지 않게
const PROMPT_TYPES = new Set(["image", "video", "audio"]);

const handoffStorageKey = (context?: SceneWindowContext) => context
  ? `${STORAGE_KEYS.canvasHandoff}:${JSON.stringify([context.account, context.bucket, context.sceneId, context.windowId, context.handoffId])}` : STORAGE_KEYS.canvasHandoff;
export function leaveCanvasHandoff(handoff: CanvasHandoff, context: SceneWindowContext | undefined = currentSceneWindow() ?? undefined): void {
  try {
    localStorage.setItem(handoffStorageKey(context), JSON.stringify({ ...handoff, context, at: Date.now() }));
  } catch {
    /* 저장소가 막혔다 — 새 창은 처음 값으로 뜬다 */
  }
}

function handoffPrompt(value: unknown): SceneModelCfg | null {
  if (!value || typeof value !== "object") return null;
  const { type, model, params } = value as SceneModelCfg;
  if (typeof type !== "string" || !PROMPT_TYPES.has(type) || typeof model !== "string" || !model) return null;
  const kept = Object.entries(params && typeof params === "object" ? params : {})
    .filter(([, v]) => typeof v === "string" || typeof v === "number" || typeof v === "boolean");
  return { type, model, params: Object.fromEntries(kept) };
}

const handoffIds = (value: unknown): string[] | null =>
  Array.isArray(value) && value.every((id) => typeof id === "string") ? (value as string[]) : null;

function handoffDraft(value: unknown): CanvasPromptDraft | null {
  if (!value || typeof value !== "object") return null;
  const { key, draft } = value as CanvasPromptDraft;
  return typeof key === "string" && key && typeof draft === "string" ? { key, draft } : null;
}

function handoffSelection(value: unknown): CanvasSelection | null {
  if (!value || typeof value !== "object") return null;
  const { sceneId, cardIds, groupIds } = value as CanvasSelection;
  const cards = handoffIds(cardIds);
  const groups = handoffIds(groupIds);
  return typeof sceneId === "string" && sceneId && cards && groups ? { sceneId, cardIds: cards, groupIds: groups } : null;
}

let handoffTaken: CanvasHandoff | null | undefined;

export function takeCanvasHandoff(): CanvasHandoff | null {
  if (handoffTaken !== undefined) return handoffTaken; // 여러 훅이 같은 값을 읽는다 — 저장소는 처음 한 번만
  handoffTaken = null;
  if (!isCanvasWindow()) return null; // 메인 창은 읽지도 지우지도 않는다
  try {
    const context = currentSceneWindow() ?? undefined;
    if (isSceneWindow() && !context) return null;
    const key = handoffStorageKey(context);
    const raw = localStorage.getItem(key);
    localStorage.removeItem(key);
    const value = raw ? (JSON.parse(raw) as Partial<CanvasHandoff> & { at?: unknown; context?: SceneWindowContext }) : null;
    if (context && (!value?.context || !sameTarget(context, value.context) || context.windowId !== value.context.windowId || context.handoffId !== value.context.handoffId)) return null;
    if (value && typeof value.at === "number" && Math.abs(Date.now() - value.at) < HANDOFF_TTL_MS
      && typeof value.promptVisible === "boolean" && Number.isInteger(value.batchCount) && (value.batchCount as number) >= 1) {
      handoffTaken = {
        promptVisible: value.promptVisible, batchCount: value.batchCount as number,
        prompt: handoffPrompt(value.prompt), promptDraft: handoffDraft(value.promptDraft), selection: handoffSelection(value.selection),
      };
    }
  } catch {
    /* 손상 — 처음 값으로 */
  }
  return handoffTaken;
}

// 넘긴 선택은 그 씬을 처음 그릴 때 한 번만 쓴다(SceneBoard) — 다른 탭에 갔다 오거나 씬을 바꿔 다시 그릴 때 옛 선택이 되살아나지 않게,
// 처음 그린 뒤 '썼다'고 표시한다. 처음 값 함수에서 바로 지우지 않는 것은 StrictMode 의 두 번 그리기가 같은 값을 받게 하려는 것.
let handoffSelectionUsed = false;

export function canvasHandoffSelection(sceneId: string): CanvasSelection | null {
  const selection = handoffSelectionUsed ? null : takeCanvasHandoff()?.selection ?? null;
  return selection?.sceneId === sceneId ? selection : null;
}

export function markCanvasHandoffSelectionUsed(): void {
  handoffSelectionUsed = true;
}
