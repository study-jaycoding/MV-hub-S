import { useRef, type Dispatch, type MutableRefObject, type SetStateAction } from "react";
import { api } from "../api";
import type { Generation } from "../types";
import type { WorkspaceCommandOperation, WorkspaceCommandTarget } from "./workspaceCommand";
import { matchesWorkspaceFilter } from "./libraryWorkspaceScope";
import { postLibraryChanged } from "./libraryBroadcast";
import { deliveryNotices } from "./useGenerationProjectActions";

interface UseGenerationWorkspaceActionsArgs {
  activeWorkspaceIds?: string[];
  activeWorkspaceScope?: "personal";
  flash: (message: string) => void;
  gensRef: MutableRefObject<Generation[]>;
  reload: (silent?: boolean, light?: boolean) => void | Promise<void>;
  selectedRef: MutableRefObject<Set<string>>;
  setGens: Dispatch<SetStateAction<Generation[]>>;
  setSelected: Dispatch<SetStateAction<Set<string>>>;
  /** 팀 탭 여부 — 팀 카드 id 는 서버 UUID 라 job_id 앵커가 필수(없으면 명시 거절). */
  teamTab?: boolean;
}

/** 로컬↔서버를 잇는 유일한 안정 앵커 — 팀 카드 id(서버 UUID)는 로컬 DB 와 매칭되지 않는다. */
function anchorOf(generation: Generation): string {
  return generation.job_id || generation.id;
}

function readableError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.replace(/^\d+:\s*/, "") || "워크스페이스 변경에 실패했습니다";
}

export function useGenerationWorkspaceActions({
  activeWorkspaceIds,
  activeWorkspaceScope,
  flash,
  gensRef,
  reload,
  selectedRef,
  setGens,
  setSelected,
  teamTab,
}: UseGenerationWorkspaceActionsArgs) {
  const runningRef = useRef<symbol | null>(null);
  const visibleFilterRef = useRef({ workspace_ids: activeWorkspaceIds, workspace_scope: activeWorkspaceScope });
  visibleFilterRef.current = { workspace_ids: activeWorkspaceIds, workspace_scope: activeWorkspaceScope };

  const onWorkspaceCommand = async (
    focus: Generation,
    operation: WorkspaceCommandOperation,
    workspace: WorkspaceCommandTarget,
    // 대상을 직접 넘기는 호출부용(캔버스 '생성 결과' 창 — 그 창의 선택·카드는 이 목록(gensRef)에 없다). 주면 그대로 쓴다.
    explicitTargets?: Generation[],
  ): Promise<boolean> => {
    if (runningRef.current) return false;
    // 적용 범위는 태그와 동일 규칙 — 포커스가 선택에 포함된 다중 선택일 때만 선택 전체,
    // 그 외엔 포커스 단건. (선택 안 된 카드에서 입력했는데 보이지 않는 선택 전체가 바뀌는 사고 방지)
    const selected = selectedRef.current;
    const multi = selected.has(focus.id) && selected.size > 1;
    const targets = explicitTargets?.length
      ? explicitTargets
      : multi ? gensRef.current.filter((g) => selected.has(g.id)) : [focus];
    if (!targets.length) return false;
    if (teamTab && targets.some((g) => !g.job_id)) {
      flash("팀 탭에서는 잡 앵커가 없는 카드(Comfy 등)의 워크스페이스를 변경할 수 없습니다");
      return false;
    }
    const ids = [...new Set(targets.map(anchorOf))];
    if (ids.length > 500) {
      flash("워크스페이스는 한 번에 최대 500개 카드까지 변경할 수 있습니다");
      return false;
    }

    const run = Symbol();
    runningRef.current = run;
    try {
      const result = await api.setGenerationWorkspace(ids, operation, workspace, !!teamTab);
      // 응답 매핑은 요청 앵커 기준 — 카드 객체의 id 는 절대 바꾸지 않고 워크스페이스 필드만
      // 패치한다(팀 카드 id 를 로컬 id 로 치환하면 선택·코멘트 패널·읽음 표시가 어긋난다).
      const byRequested = new Map(
        result.updates.map((update) => [update.requested_id, update.generation]),
      );
      const changedAnchors = new Set(result.changed);
      // 지금 보고 있는 공간 **집합**에서 빠지는 카드만 목록에서 뺀다(중복 선택, 2026-09-14).
      //  A·B 를 같이 보는 중에 A 카드를 **B 로** 옮기면 계속 보여야 한다 — 단수 비교였다면
      //  '다른 공간으로 갔다'며 사라졌다.
      const droppedCardIds = new Set<string>();
      const apply = (generations: Generation[]) =>
        generations.flatMap((generation) => {
          const anchor = anchorOf(generation);
          const updated = byRequested.get(anchor);
          if (!updated) return [generation];
          if (changedAnchors.has(anchor) && !matchesWorkspaceFilter(
            { ...generation, ...updated }, visibleFilterRef.current,
          )) {
            droppedCardIds.add(generation.id);
            return [];
          }
          return [
            {
              ...generation,
              workspace_scope: updated.workspace_scope,
              workspace_id: updated.workspace_id,
              workspace_name: updated.workspace_name,
            },
          ];
        });
      const optimistic = apply(gensRef.current);
      gensRef.current = optimistic;
      setGens((current) => {
        const next = apply(current);
        gensRef.current = next;
        return next;
      });
      if (droppedCardIds.size) {
        setSelected((current) => {
          const next = new Set(current);
          for (const id of droppedCardIds) next.delete(id);
          return next;
        });
      }

      const verb = operation === "assign" ? "적용" : "제거";
      // changed=0 이유를 연산별로 구분 — assign 은 '이미 그 공간', remove 는 '그 공간 소속이 아님'.
      // (같은 문구로 뭉뚱그리면 #+/#- 혼동을 사용자가 알아챌 수 없다.)
      const projectNote =
        operation === "assign"
          ? result.project
            ? ` — 프로젝트 '${result.project.name}' 배정`
            : ""
          : " — 프로젝트 소속도 해제";
      flash(
        [
          result.changed.length
            ? `워크스페이스 ${result.workspace.name} ${verb}: ${result.changed.length}개${projectNote}`
            : operation === "assign"
              ? `이미 ${result.workspace.name} 워크스페이스로 지정된 카드입니다 — 변경 없음`
              : `${result.workspace.name} 소속 카드가 아니라서 제거(#-)할 것이 없습니다`,
          ...deliveryNotices(result),
        ].join(" · "),
      );
      // 재클릭 가드는 명령 확정(위 flash) 시점에 푼다 — 프록시 모드에선 아래 전체 reload 가
      // 수 초라, 그동안 클릭이 전부 무시되면 '여러 번 눌러야 되는' 것처럼 보인다(팀원 실측).
      // reload 중 재클릭이 와도 서버는 unchanged 로 응답하므로 안전하다.
      if (runningRef.current === run) runningRef.current = null;
      if (result.changed.length) postLibraryChanged();
      try {
        await reload(false, false);
      } catch {
        // 서버 변경은 이미 확정됐다. 새로고침 실패를 변경 실패로 오인해 같은 명령을 다시
        // 입력하게 하지 않고, 현재 응답으로 갱신한 카드 상태를 그대로 유지한다.
        flash("워크스페이스 변경은 완료됐지만 목록 새로고침에 실패했습니다");
      }
      return true;
    } catch (error) {
      flash(readableError(error));
      return false;
    } finally {
      if (runningRef.current === run) runningRef.current = null;
    }
  };

  return { onWorkspaceCommand };
}
