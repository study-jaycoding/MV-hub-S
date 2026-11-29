import type { Workspace, WorkspaceContext } from "../types";
import { loadJSON, saveJSON } from "./storage";
import { STORAGE_KEYS } from "./storageKeys";

export const UNKNOWN_WORKSPACE: WorkspaceContext = {
  scope: "unknown",
  id: null,
  name: null,
};

/**
 * 선택 워크스페이스(크레딧 컨텍스트) 영속화.
 *
 * 라이브러리 수동 필터(workspace_id)와 별도 키로 저장한다. 공유·리뷰는 이 컨텍스트를
 * 자동 조회에 사용하지만 작업 공간의 수동 필터는 유지한다. 관리/에셋 창도 이 키를 따라간다.
 */
export function loadStoredWorkspaceContext(): WorkspaceContext | null {
  const value = loadJSON<Partial<WorkspaceContext>>(STORAGE_KEYS.workspaceContext);
  if (!value || typeof value !== "object") return null;
  if (value.scope === "team" && typeof value.id === "string" && value.id.trim()) {
    return { scope: "team", id: value.id, name: typeof value.name === "string" ? value.name : null };
  }
  if (value.scope === "personal") return { scope: "personal", id: null, name: null };
  return null;
}

export function saveStoredWorkspaceContext(context: WorkspaceContext): void {
  saveJSON(STORAGE_KEYS.workspaceContext, context);
}

export function workspaceContextOf(item: Workspace | null | undefined): WorkspaceContext {
  if (!item) return UNKNOWN_WORKSPACE;
  const name = item.name?.trim() || null;
  if (!name) return { scope: "personal", id: null, name: null };
  const id = item.id?.trim() || null;
  return id ? { scope: "team", id, name } : UNKNOWN_WORKSPACE;
}

export function selectedWorkspaceContext(items: Workspace[]): WorkspaceContext {
  const selected = items.find((item) => item.is_selected);
  if (selected) return workspaceContextOf(selected);
  return workspaceContextOf(items.find((item) => !item.name));
}

/**
 * 브라우저에 저장된 팀 id와 에이전트가 보고한 최신 목록을 합친다.
 *
 * 저장 필터에는 workspace id만 있으므로 새로고침 직후에는 팀 이름이 비어 있을 수 있다.
 * 그 상태로 생성하면 카드에는 id만 남고 표시 이름이 유실된다. 같은 id가 보고 목록에 있을
 * 때만 정식 이름을 채우며, 사용자가 명시적으로 고른 개인/팀 선택은 바꾸지 않는다.
 */
export function reconcileReportedWorkspaceContext(
  current: WorkspaceContext,
  items: Workspace[],
): WorkspaceContext {
  if (current.scope === "team" && current.id) {
    const matched = items.find((item) => item.id?.trim() === current.id);
    const name = matched?.name?.trim();
    // ★확정된 팀 선택은 **그대로 둔다** — 목록에서 보완하는 것은 이름뿐이다.
    //  예전엔 찾은 항목을 통째로 변환했는데, 그 항목의 이름이 비어 있으면 workspaceContextOf 가
    //  개인 공간으로 분류해 **사용자가 고른 적 없는 공간**으로 넘어갔다. 목록에 없어도 유지한다
    //  (권한을 잃었는지 목록 조회가 실패한 것인지 여기서는 구분할 수 없다).
    return name && name !== current.name ? { ...current, name } : current;
  }
  return current.scope === "unknown" ? selectedWorkspaceContext(items) : current;
}

export function isGenerationWorkspaceReady(context: WorkspaceContext): boolean {
  if (context.scope === "personal") return true;
  if (context.scope !== "team") return false;
  return Boolean(context.id?.trim() && context.name?.trim());
}

export function sameWorkspace(a: WorkspaceContext, b: WorkspaceContext): boolean {
  return a.scope === b.scope && (a.scope !== "team" || (a.id?.trim() || null) === (b.id?.trim() || null));
}

export function workspaceMismatch(a: WorkspaceContext, b: WorkspaceContext): boolean {
  return a.scope !== "unknown" && b.scope !== "unknown" && !sameWorkspace(a, b);
}

/**
 * 목록에서 '지금 활성인 워크스페이스' 한 건을 고른다.
 *
 * 기준은 앱에서 고른 컨텍스트다 — 팀이면 그 id, 개인이면 이름 없는 항목. 아직 확정 전(unknown)
 * 일 때만 CLI 가 선택 중인 항목으로 폴백한다. 계정 메뉴 게이지와 하단 상태줄이 같은 값을 쓰도록
 * 이 규칙을 한 곳에 둔다.
 */
/**
 * 지금 보고 있는 공간의 잔액. **폴백을 두지 않는다.**
 *
 * `account status` 는 CLI 전역 선택 기준인데, 허브는 이제 그 전역을 바꾸지 않는다(에이전트가 생성
 * 직전에 요청의 공간으로 맞춘다) → 그 값은 앱 선택과 무관하다. 그래서 목록에서 고른 값만 쓴다.
 * 찾지 못하면 **미확인(null)** 이다 — 다른 공간의 숫자를 보여 주면 크레딧을 잘못 읽는다.
 * ★`0` 은 정상 잔액이므로 `??` 로 다른 값을 채워 넣으면 안 된다(그래서 여기서 한 번에 정한다).
 */
export function scopedCredits(
  items: Workspace[] | null | undefined,
  context: WorkspaceContext,
): number | null {
  if (!items) return null;
  const credits = activeWorkspaceOf(items, context)?.credits;
  return typeof credits === "number" && Number.isFinite(credits) ? credits : null;
}

export function activeWorkspaceOf<T extends Workspace>(
  items: T[],
  context: WorkspaceContext,
): T | undefined {
  if (context.scope === "team") return items.find((item) => item.id === context.id);
  if (context.scope === "personal") return items.find((item) => !item.name);
  return items.find((item) => item.is_selected) || items.find((item) => !item.name);
}
