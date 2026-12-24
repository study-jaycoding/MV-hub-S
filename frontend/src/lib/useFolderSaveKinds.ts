// 폴더 우클릭 메뉴의 저장 단추 — 이 프로젝트에서 할 수 있는 것만 남긴다. 권한은 메뉴를 열 때마다 서버에 묻는다(역할이 그사이 바뀔 수 있다).
import { useEffect, useState } from "react";
import { folderMenuKinds, type FolderActionKind, type FolderMenuTab } from "./folderContextMenu";
import { manageApi } from "./manageApi";

type SaveAccess = { manage: boolean; final: boolean };

/** opening = 메뉴를 한 번 연 것(열 때마다 새 객체, 닫혀 있으면 null). ready 가 거짓이면 답을 기다리는 중 — 단추를 누를 수 없게 둔다. */
export function useFolderSaveKinds(
  tab: FolderMenuTab,
  projectId: string | null,
  opening: object | null,
): { kinds: FolderActionKind[]; ready: boolean } {
  const [answer, setAnswer] = useState<{ opening: object; access: SaveAccess } | null>(null);
  const ask = tab === "team" && projectId !== null && opening !== null;
  useEffect(() => {
    if (!ask) return;
    let alive = true;
    const settle = (access: SaveAccess) => { if (alive) setAnswer({ opening, access }); };
    manageApi.savePermissions(projectId).then(
      // 칸이 없는 옛 서버는 종전처럼 둘 다 보인다 — 서버가 거른다
      (reply) => settle(reply && reply.permissions === undefined && Array.isArray(reply.targets) ? { manage: true, final: true }
        : { manage: reply?.permissions?.manage === true, final: reply?.permissions?.final === true }),
      () => settle({ manage: false, final: false }),
    );
    return () => { alive = false; };
  }, [ask, projectId, opening]);
  // 답을 기다리는 동안 초점은 메뉴 자신에 있다. 사용자가 그사이 다른 단추로 옮겼으면 빼앗지 않는다.
  const ready = tab !== "team" || answer?.opening === opening;
  useEffect(() => {
    const menu = document.activeElement;
    if (ask && ready && menu?.matches(".folder-ctx-menu")) menu.querySelector<HTMLElement>(".folder-ctx-btn:not(:disabled)")?.focus();
  }, [ask, ready]);
  const kinds = folderMenuKinds(tab);
  if (tab !== "team") return { kinds, ready: true };
  if (!answer || !ready) return { kinds, ready: false };
  return { kinds: kinds.filter((kind) => (kind === "save-shared" ? answer.access.manage : answer.access.final)), ready: true };
}
