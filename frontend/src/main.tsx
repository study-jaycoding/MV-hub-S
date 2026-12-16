import { flushSceneWriterInput, startSceneWriter } from "./lib/sceneWriter";
import { StrictMode, Suspense, lazy, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { PromptProvider } from "./lib/prompt";
import { installFileDropGuard } from "./lib/media";
import { adoptAssetsWindowName, adoptCanvasCoordinator, announceAssetsWindow, announceCanvasWindow, claimCanvasWindow, claimSceneWriter, claimSceneWindow, currentSceneWindow, EMBED_MODES, findFloatingCanvas, findSceneWindows, isCanvasFollower, isCanvasWindow, isSceneWindow, openerSceneWritesSettled, rememberEmbedWindowRect, retireCanvasWindow, setCanvasFloatStart, setCanvasReturnRead, setSceneWriterRead, shareCanvasMemory, setSceneOwnershipChanged } from "./lib/popupWindows";
import { applyAccent, applyReduceMotion, loadAccent, loadLang, loadReduceMotion } from "./lib/theme";
import { bootSceneStore, notifySceneUnloadRecovery, readLegacyScenesRaw, recoverSceneUnloadJournal, restoreUndoHistories, setSceneUnloadInputFlush } from "./lib/sceneBoot";
import { readWorkingBucket, refreshSceneStore, setAsidePendingWrites, settleSceneWrites } from "./lib/sceneStore";
import { installApiGate } from "./lib/http";
import { installPopupLogoutWatch } from "./lib/otherTabLogout";
import { t } from "./lib/i18n";
import "./styles.css";

// 코드 스플리팅 — 메인 앱과 Assets 팝업을 별도 청크로. 메인 창은 App 청크만, 팝업(?embed=assets)은
// AssetsWindow 청크만 받는다(서로의 큰 코드를 안 받음 → 초기 로드 축소).
const App = lazy(() => import("./App"));
const AssetsWindow = lazy(() =>
  import("./components/AssetsWindow").then((m) => ({ default: m.AssetsWindow })),
);
// PM 대시보드(분리형) — `?embed=manage` 전용 청크. 메인 앱 코드와 분리.
const ManageWindow = lazy(() =>
  import("./components/ManageWindow").then((m) => ({ default: m.ManageWindow })),
);
// MV Agent 별도 창 — `?embed=agent` 전용 청크(칸만)
const AgentWindow = lazy(() =>
  import("./components/agent-chat/AgentWindow").then((m) => ({ default: m.AgentWindow })),
);
const ResolvePanelApp = lazy(() =>
  import("./components/resolvePanel/ResolvePanelApp").then((m) => ({ default: m.ResolvePanelApp })),
);
// 클린 피드 전용 창(로컬 허브가 띄운 키오스크 크롬) — `?cleanfeed=<세션>&key=` 전용 청크. EMBED_MODES 에 넣지 않는다(분리 창 옵션과 무관).
const CleanFeedApp = lazy(() =>
  import("./components/timeline/CleanFeedApp").then((m) => ({ default: m.CleanFeedApp })),
);

// 저장된 강조색·언어·모션설정을 렌더 전에 적용(FOUC 방지)
applyAccent(loadAccent());
document.documentElement.setAttribute("lang", loadLang());
applyReduceMotion(loadReduceMotion());
installFileDropGuard(); // 받는 곳이 없는 자리에 놓인 파일을 브라우저가 새 탭으로 열지 않게(분리 창도 같다)
installApiGate(); // 모든 fetch 앞 관문 — 다른 탭 로그아웃 뒤 멈춤·늦은 401 판정(Jay 결정 4B). 어떤 요청보다 먼저 건다

// `/?embed=assets` 로 열면 Assets 만 독립 창으로 렌더(분리된 브라우저 창).
const query = new URLSearchParams(window.location.search);
const embed = query.get("embed");
// 트레이 MV Assets 로 바로 연 어셋 창(본창이 연 창이 아니라 이름이 없다) — 본창에서 연 어셋 창과 같은 자리 기억을 쓴다(12-16)
if (embed === EMBED_MODES.assets && !window.name && !window.opener) adoptAssetsWindowName();
rememberEmbedWindowRect(); // 별도 창(Assets·관리·캔버스·Agent)은 닫힐 때 자리·크기를 적어 다음에 그 자리로 뜬다 — 메인 창은 아무것도 안 한다
const cleanFeed = query.get("cleanfeed");

const root = createRoot(document.getElementById("root")!);

function render(children: React.ReactNode) {
  root.render(
    <StrictMode>
      <PromptProvider>
        <Suspense fallback={null}>{children}</Suspense>
      </PromptProvider>
    </StrictMode>,
  );
}

function SceneBootNotice({ onReady }: { onReady: () => void }) {
  useEffect(onReady, [onReady]);
  return null;
}

// 씬 저장소를 못 열면 **빈 데이터로 진행하지 않는다**. 빈 캔버스로 띄우면 사용자는 작업물이 사라진 줄
// 알고, 그 상태의 저장이 멀쩡한 백업까지 덮을 수 있다(적대 리뷰 r3). 이유를 보여 주고 멈춘다.
// 그리고 **앱이 안 떠도 자료는 꺼낼 수 있게** 옛 저장소 원문을 파일로 내려받는 단추를 둔다.
function renderStoreError(message: string) {
  const host = document.getElementById("root")!;
  host.innerHTML = "";
  const box = document.createElement("div");
  box.style.cssText =
    "max-width:560px;margin:14vh auto;padding:22px 26px;border:1px solid #4a3030;border-radius:12px;" +
    "background:#1a1316;color:#cdd3dc;font:14px/1.7 'Malgun Gothic',system-ui,sans-serif";
  const title = document.createElement("b");
  title.style.cssText = "display:block;margin-bottom:8px;font-size:16px;color:#ff9b9b";
  title.textContent = t("캔버스 저장소를 열지 못했습니다");
  const body = document.createElement("p");
  body.style.cssText = "margin:0 0 14px";
  body.textContent = t("작업물은 그대로 있습니다. 브라우저가 저장소를 막고 있거나(시크릿 창·사이트 데이터 차단) 다른 창이 쓰고 있을 수 있습니다. 다른 창을 닫고 다시 시도하세요.");
  const detail = document.createElement("p");
  detail.style.cssText = "margin:0 0 14px;font-size:12px;color:#8a93a2";
  detail.textContent = message;
  const buttonCss =
    "padding:7px 16px;border-radius:8px;font-weight:700;cursor:pointer;margin-right:8px;";
  const retry = document.createElement("button");
  retry.textContent = t("다시 시도");
  retry.style.cssText = buttonCss + "border:1px solid #3c4a2e;background:#2f3a24;color:#c4e84a";
  retry.onclick = () => window.location.reload();
  box.append(title, body, detail, retry);
  // 옛 저장소에 씬이 남아 있으면 원문 그대로 내려받게 한다 — 파싱·이관을 거치지 않으므로 내용이
  // 일부 깨져 있어도 건질 수 있다.
  const raw = readLegacyScenesRaw();
  if (raw) {
    const rescue = document.createElement("button");
    rescue.textContent = t("옛 캔버스 자료 내려받기");
    rescue.style.cssText = buttonCss + "border:1px solid #3a4150;background:#1f242d;color:#cdd3dc";
    rescue.onclick = () => {
      const url = URL.createObjectURL(new Blob([raw], { type: "application/json" }));
      const link = document.createElement("a");
      link.href = url;
      link.download = `mvhub-scenes-legacy-${new Date().toISOString().slice(0, 10)}.json`;
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 10_000);
    };
    box.append(rescue);
  }
  host.append(box);
}

// 분리 창(Assets·관리)은 씬을 쓰지 않는다 — 저장소 부팅을 기다리게 하면 씬 이관이 실패했을 때 이
// 창들까지 막히고, 창을 열 때마다 쓸데없이 이관·흡수를 돌린다(Codex). 먼저 갈라 보낸다.
if (cleanFeed) {
  // 전용 프로필이라 로그인·씬 저장소가 없다 — 그 무엇도 부팅하지 않고 이 화면만
  render(<CleanFeedApp session={cleanFeed} keyValue={query.get("key") ?? ""} />);
} else if (embed === EMBED_MODES.assets) {
  installPopupLogoutWatch(); // 분리 창에는 메인의 인증 훅이 없다 — 다른 탭 로그아웃을 여기서 본다(Jay 결정 4B). 창의 리스너보다 먼저
  announceAssetsWindow(); // 본창의 [어셋] 단추가 이 창을 안다(트레이로 먼저 띄웠어도)
  render(<AssetsWindow />);
} else if (embed === EMBED_MODES.manage) {
  installPopupLogoutWatch();
  render(<ManageWindow />);
} else if (embed === EMBED_MODES.agent) {
  installPopupLogoutWatch();
  render(<AgentWindow />);
} else if (embed === EMBED_MODES.resolvePanel) {
  // 패널은 자체 로그인·인증 이벤트 처리를 갖고 씬 저장소는 쓰지 않는다.
  render(<ResolvePanelApp />);
} else if (isCanvasWindow() && retireCanvasWindow()) {
  // 잠금이 없는 주소에 남은 캔버스 창 — 알리지도 저장소를 열지도 않고 물러난다(lib/popupWindows). 메인 창이 떠 있음으로 바뀌지 않게 announce 앞이다.
} else {
  setSceneUnloadInputFlush(flushSceneWriterInput);
  let storeBooted!: (ok: boolean) => void;
  const storeReady = new Promise<boolean>(resolve => { storeBooted = resolve; });
  let appReady = false;
  shareCanvasMemory(async context => {
    if (!await storeReady) return false;
    return settleSceneWrites(context ? 3000 : 10_000);
  });
  setCanvasReturnRead(refreshSceneStore);
  setSceneOwnershipChanged(() => setAsidePendingWrites(true));
  // 캔버스 탭을 휠 클릭해 연 창(EMBED_MODES.canvas)도 여기 — 앱 그대로다(캔버스 탭에선 머리줄만 뺀다, App). 제목을 달리 둔다: 허브가 별도 창을
  //  제목으로 찾아 올린다. 떠 있다고 메인 창에 알린다 — 메인 창은 그동안 캔버스 자리를 비운다(lib/popupWindows)
  if (isCanvasWindow()) {
    document.title = `${document.title} — 캔버스`;
  } else {
    setCanvasReturnRead(refreshSceneStore); // 그 창이 닫히면 저장본을 다시 읽은 뒤에 캔버스를 돌려준다
    setCanvasFloatStart(setAsidePendingWrites); // 다른 창에 떴다 — 이 창에 밀린 쓰기가 그 창의 편집을 덮지 않게
    setSceneWriterRead(async () => { // 쓰던 탭이 끝났다 — 저장본을 읽어야 쓰기가 풀린다. 되돌리기 기록은 못 읽어도 부팅처럼 기록 없이 연다
      if (!await storeReady) return false;
      const read = await refreshSceneStore();
      if (read) {
        await recoverSceneUnloadJournal();
        await restoreUndoHistories(1500, true);
        if (appReady) notifySceneUnloadRecovery();
      }
      return read;
    });
  }
  // ★순서를 강제한다: (떠 있는 창 알기) → 저장소 열기·이관 완료 → App 마운트 → (App 안에서) 백업 미러.
  //  App 의 effect 로 미루면 늦다 — 첫 렌더에서 이미 씬 목록을 읽는다(useSceneCoordination).
  //  메인 창은 떠 있는 캔버스 창을 먼저 안다(첫 그리기·배경 작업이 씬을 쓰지 않게), 새로 고친 캔버스 창은 넘긴 쓰기가 저장된 뒤에 읽는다.
  //  캔버스 창은 저장소를 열기 전에 하나로 정한다 — 다른 캔버스 창이 있으면 알리지도 열지도 않고 물러난다(둘이 함께 쓰지 않게).
  const claimThenSettle = async () => {
    const claimed = isSceneWindow() ? await claimSceneWindow() : await claimCanvasWindow();
    if (!claimed) {
      document.body.textContent = t("캔버스가 이미 다른 창에 떠 있거나 창 상태를 확인하지 못했습니다.");
      return false;
    }
    announceCanvasWindow(); // 메인 창의 되돌리기 기록·복사한 노드도 이때 받아 온다
    return isSceneWindow() || openerSceneWritesSettled();
  };
  const ready = isCanvasWindow() ? claimThenSettle() : Promise.all([claimSceneWriter(), findFloatingCanvas(), findSceneWindows()]).then(([, , found]) => found);
  void ready.then(async (go) => {
    if (!go) {
      storeBooted(false);
      if (!isCanvasWindow()) return renderStoreError(t("창 상태를 확인하지 못했습니다"));
      return window.close();
    }
    const result = await bootSceneStore();
    storeBooted(result.kind === "ready");
    if (result.kind === "failed") return renderStoreError(result.error);
    if (isCanvasWindow() && !isSceneWindow() && !await adoptCanvasCoordinator()) return window.close();
    try { await recoverSceneUnloadJournal(); }
    catch (error) {
      // 승격과 겹친 실패는 follower 화면을 유지한다. promoteToWriter가 복구부터 다시 시도한다.
      if (!isCanvasFollower()) return renderStoreError(error instanceof Error ? error.message : String(error));
    }
    const context = currentSceneWindow();
    if (isSceneWindow() && (!context || !readWorkingBucket(context.bucket).some(scene => scene.id === context.sceneId))) return renderStoreError(t("대상 캔버스를 읽지 못했습니다."));
    await restoreUndoHistories(); // 새로 고치기 전의 되돌리기 기록 — 보드가 처음 열릴 때 바로 쓰게(늦으면 기다리지 않고 띄운다)
    render(<><App /><SceneBootNotice onReady={() => { appReady = true; notifySceneUnloadRecovery(); }} /></>);
    startSceneWriter();
  });
}
