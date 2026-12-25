import { askConfirm, askNotice } from "./askConfirm";
import { t } from "./i18n";
import { CONFIRM_STALE } from "./useScopedConfirm";
// 저장하지 못한 것이 있는 동안 창을 닫거나 새로고침하면 브라우저가 한 번 묻게 하는 문지기(beforeunload). 묻는 글은 브라우저의 것이다.
//  · holdUnload(이름, 켬) — 누가 쥐고 있는 동안만 묻는다(편집 탭의 '저장 안 됨' 문서 · 캔버스 저장 실패 · 작업표 설명 초안 · 부분 수정 창 —
//    56회차 전에는 편집 탭뿐이었다). 이름은 아래 PLACES 의 것 — 안내 글이 쥔 곳을 말한다.
//  · **이 문지기는 사용자가 직접 창을 닫거나 새로고침할 때의 것이다.** 앱이 스스로 하는 새로고침은 reloadNow() 로 문지기를 풀고 한다 —
//    서버·계정의 상태를 이미 바꾼 뒤라 '머무르기'를 고르면 화면만 옛 상태로 남는다(계정 전환·로그아웃·DB 가져오기·서버 주소 전환.
//    Codex 배포 전 재검토 2026-10-13). 그런 길 가운데 사용자가 미리 고를 수 있는 것(로그아웃·업데이트 완료)은 unloadHeld() 로 먼저 묻는다.
let changes = 0; // 새로 쥔 횟수 — 묻는 동안 사라질 것이 더 생겼으면 그 답을 쓰지 않는다(저장이 끝나 놓은 것은 그대로 나간다)
const holders = new Set<string>();
let planningSave: Promise<void> | null = null;
const PLACES: Record<string, string> = { "edit-docs": "편집 탭", "scene-save": "캔버스", "task-desc": "작업표 설명", "partial-edit": "부분 수정 창",
  "member-planning": "PM 관리 표", "member-credit": "PM 관리 표", comment: "코멘트", "tag-save": "태그" };

/** 저장하지 못한 것을 쥔 쪽이 있는가 — 앱이 스스로 새로고침하기 전에 묻는 데 쓴다. */
export const unloadHeld = (): boolean => holders.size > 0;
/** 저장하지 못한 것을 쥔 곳("편집 탭" · "편집 탭·캔버스", 없으면 "") — 안내 글에 쓴다. */
//  이름의 ':' 앞이 곳이다 — 같은 곳이 여럿 떠 있어도(코멘트 창 둘) 한 번만 말한다.
export const unsavedPlaces = (): string => [...new Set([...holders].map((name) => PLACES[name.split(":")[0]] ?? name))].join("·");

const warn = (event: BeforeUnloadEvent) => {
  event.preventDefault();
  event.returnValue = "";
};

export function holdUnload(name: string, on: boolean): void {
  if (!on && name === "member-planning") planningSave = null; // 떠난 표의 저장이 다음 표의 보호를 풀지 않게
  const before = holders.size;
  if (on) holders.add(name);
  else holders.delete(name);
  // 바뀐 것이 없으면 리스너도 그대로 — 캔버스는 저장이 성공할 때마다 '놓는다'고 부른다(56회차). 창 없는 곳(node 시험)에서 부르는 모듈도 있다.
  if (holders.size > before) changes++;
  if (holders.size === before || typeof window === "undefined") return;
  if (holders.size) window.addEventListener("beforeunload", warn); // 같은 함수라 여러 번 걸어도 하나다
  else window.removeEventListener("beforeunload", warn);
}

export function reloadNow(): void {
  changes++;
  holders.clear();
  window.removeEventListener("beforeunload", warn);
  window.location.reload();
}

/** '끝났으니 새 화면을 연다'는 새로고침(업데이트 완료) — 저장하지 못한 것이 있으면 하지 않고 false 를 돌려준다(부르는 쪽이 알린다).
 *  **새로고침하는 그 순간에** 본다: 예약한 뒤(0.5초 남짓) 그사이에 '저장 안 됨'이 생길 수 있다(Codex 재검토 3회째). */
export function reloadIfFree(): boolean {
  if (unloadHeld()) return false;
  window.location.reload();
  return true;
}

/** 다른 탭 로그아웃 뒤 멈춘 화면을 떠나기 전(Jay 결정 4B) — 저장하지 못한 것이 아직 있으면 묻는다. 계속해도 되면 true. */
type Ask = (message: string, options: { confirmLabel: string }) => Promise<boolean>;
let asking = false;
async function canLeave(message: string, ask: Ask, confirmLabel = "나가기"): Promise<boolean> {
  if (asking) return false;
  asking = true;
  const before = changes;
  try {
    if (!await ask(message, { confirmLabel })) return false;
    if (before !== changes) void askNotice(CONFIRM_STALE);
    return before === changes;
  } finally {
    asking = false;
  }
}

export const confirmLeaveUnsaved = async (ask: Ask = askConfirm, logout = false): Promise<boolean> =>
  !unloadHeld() || (logout
    ? canLeave(`${unsavedPlaces()}에 저장하지 못한 변경이 있습니다. 로그아웃하면 그 변경은 사라집니다. 계속할까요?`, ask, "로그아웃")
    : canLeave(`${unsavedPlaces()}에 저장하지 못한 변경이 있습니다. 옮겨 적으셨나요? 계속하면 그 변경은 사라집니다.`, ask));

/** 관리 표의 크레딧 또는 프로젝트 설정이 아직 저장되지 않았는가 */
export const creditsUnsaved = (): boolean => holders.has("member-credit") || holders.has("member-planning");

// 저장 큐는 순서대로 끝난다. 마지막 저장 뒤 React 효과보다 먼저 이동할 수 있어 최신 초안을 직접 확인한다.
export function trackPlanningSave(save: Promise<void>, hasEdits: () => boolean): void {
  planningSave = save;
  void save.then(() => {
    if (planningSave !== save) return;
    planningSave = null;
    if (!hasEdits()) holdUnload("member-planning", false);
  });
}

export const confirmLeaveCredits = async (ask: Ask = askConfirm): Promise<boolean> => {
  if (planningSave && holders.has("member-planning")) {
    // 칸을 떠나며 시작한 저장을 잠깐 기다린다. 충돌 창이나 느린 응답은 이탈 확인으로 돌아간다.
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([planningSave, new Promise<void>(resolve => { timer = setTimeout(resolve, 800); })]);
    } finally {
      clearTimeout(timer);
    }
  }
  return !creditsUnsaved() || canLeave(t("관리 표에 저장하지 않은 크레딧 또는 프로젝트 설정이 있습니다. 나가면 입력이 사라집니다. 나갈까요?"), ask);
};

/** 묻기 전에 받아 두고 답한 뒤 견준다 — 달라졌으면 묻는 동안 저장하지 못한 것이 더 생긴 것이다 */
export const unsavedMark = (): number => changes;

/** 저장하지 못한 것이 있을 때 확인 창의 글 뒤에 붙이는 한 줄(없으면 빈 문자열) — 새로고침으로 끝나는 작업을 **시작하기 전에** 알린다. */
export const unsavedNote = (): string =>
  unloadHeld() ? `\n\n${unsavedPlaces()}에 저장하지 못한 변경이 있습니다 — 이 작업이 끝나면 화면이 새로고침되어 그 변경은 사라집니다.` : "";

// 앱이 곧 떠난다(로그아웃 요청을 보내고 응답을 기다리는 동안) — 그사이의 편집은 받지 않는다(useEditDoc). 로그아웃의 확인은 요청 전에
//  한 번뿐이라, 그 뒤에 새로 생긴 '저장 안 됨'은 묻지 못한 채 새로고침에 사라진다. 응답 뒤에 다시 물을 수도 없다 — 서버는 이미
//  로그아웃됐다(머무르면 화면만 옛 계정의 것으로 남는다. Codex 재검토 3회째).
let leaving = false;
export const setLeaving = (on: boolean): void => {
  leaving = on;
};
export const isLeaving = (): boolean => leaving;
