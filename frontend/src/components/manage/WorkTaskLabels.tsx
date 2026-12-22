import { useT } from "../../lib/i18n";
import { FolderReviewCount } from "../common/FolderReviewCount";
import { CommentIcon } from "../common/ViewIcons";
import { ColorTag } from "./ColorTag";
import { cutIsHeld } from "./taskPreviews";
import type { Task, WorkViewProps } from "./types";

export function WorkReviewCount({ task }: { task: Pick<Task, "cuts" | "gen_count"> }) {
  let final = 0;
  let held = 0;
  for (const cut of task.cuts || []) {
    if (cut.is_final) final += 1;
    else if (cutIsHeld(cut)) held += 1;
  }
  return <FolderReviewCount counts={{ final, held }} total={task.gen_count ?? task.cuts?.length ?? 0} showUnit />;
}

export function WorkCommentCount({ task }: { task: Task }) {
  const t = useT();
  const count = task.comment_count ?? 0;
  const unread = task.comment_unread;
  const label = unread === undefined
    ? t("코멘트 {count}개").replace("{count}", String(count))
    : t("코멘트 {count}개 · 미확인 {unread}개").replace("{count}", String(count)).replace("{unread}", String(unread));
  return (
    <span className={"work-comment-count " + (!count ? "zero" : unread ? "unread" : "read")}
      role="img" title={label} aria-label={label}>
      <CommentIcon />
      <span>{count}</span>
    </span>
  );
}

export function WorkFolderButton({ task, colorMap, onOpen }: {
  task: Task;
  colorMap?: WorkViewProps["colorMap"];
  onOpen?: WorkViewProps["onOpenFolder"];
}) {
  const t = useT();
  const value = task.sequence || task.name;
  const tag = <ColorTag field="sequence" value={value} colorMap={colorMap} plainClass="work-seq-plain" />;
  return onOpen ? (
    <button type="button" className="work-folder-button" title={t("폴더 열기")} aria-haspopup="dialog"
      aria-label={t("폴더 {name} 열기").replace("{name}", value)}
      onClick={(event) => {
        event.stopPropagation();
        onOpen(task, event.currentTarget);
      }}>
      {tag}
    </button>
  ) : tag;
}
