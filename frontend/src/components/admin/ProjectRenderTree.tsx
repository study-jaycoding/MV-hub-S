import { visibleProjectFolderRoots, type ProjectFolderEntry } from "../../lib/projectFolderTree";
import { useT } from "../../lib/i18n";
import { FolderTreeView } from "../common/FolderTreeView";

export type { ProjectFolderEntry } from "../../lib/projectFolderTree";

export function ProjectRenderTree({
  state,
  loading,
  onSelect,
}: {
  state?: ProjectFolderEntry;
  loading?: boolean;
  onSelect: (path: string) => void;
}) {
  const tr = useT();
  if (loading && !state?.tree) return <div className="proj-folder-empty">폴더 구조 로딩</div>;
  if (!state?.root_path) return null;
  if (state.error) return <div className="proj-folder-error">{state.error}</div>;
  if (!state.tree) return <div className="proj-folder-empty">Render 폴더 구조 없음</div>;
  return (
    <div className="proj-folder-panel" title={state.render_path || state.root_path}>
      <FolderTreeView
        nodes={visibleProjectFolderRoots(state.tree)}
        selectedPath={state.selected_path || ""}
        onSelect={onSelect}
      />
      {state.incomplete && <div className="proj-folder-empty">{tr("폴더 파일 수 확인하지 못함")}</div>}
      {state.truncated && <div className="proj-folder-empty">일부만 표시</div>}
    </div>
  );
}
