// 보드 뷰 — 폴더 자동 작업의 상태는 컷에서 파생되고 수동 작업만 드래그로 상태를 옮긴다.
import { useRef, useState, type CSSProperties } from "react";
import { fmtElapsed } from "../../lib/format";
import { formatCredits } from "../../lib/formatCredits";
import { useT } from "../../lib/i18n";
import { useDragEndReset } from "../../lib/useDragEndReset";
import { CalendarIcon, PersonIcon } from "../common/ViewIcons";
import { ClockIcon } from "../generation/GenerationCardIcons";
import { ColorTag } from "./ColorTag";
import { CutThumbs } from "./CutThumbs";
import {
  GEN_MIME,
  STATUSES,
  TASK_MIME,
  taskAccess,
  taskIsReadOnly,
  workActivityStatusLabel,
  type WorkViewProps,
} from "./types";
import { WorkCommentCount, WorkFolderButton, WorkReviewCount } from "./WorkTaskLabels";

export const BOARD_STATUS_VALUES = ["in_progress", "hold", "publish", "done"] as const;
const BOARD_COLUMNS = STATUSES.filter((status) =>
  BOARD_STATUS_VALUES.includes(status.v as (typeof BOARD_STATUS_VALUES)[number]),
);

export function BoardView(props: WorkViewProps) {
  const { tasks, seqOptions, thumb, disabled, colorMap, readOnly, onPatch, onLinkGen, onUnlinkGen, onOpenFolder } = props;
  const t = useT();
  const [dragOver, setDragOver] = useState<string | null>(null);
  const controlCard = useRef<string | null>(null);
  useDragEndReset(dragOver !== null, () => setDragOver(null));

  return (
    <div className="kanban kanban-flow">
      {BOARD_COLUMNS.map((col) => {
        const items = tasks.filter((task) => task.status === col.v);
        return (
          <section
            key={col.v}
            className={"kanban-col" + (dragOver === col.v ? " drop" : "")}
            onDragOver={(e) => {
              if (e.dataTransfer.types.includes(TASK_MIME)) {
                e.preventDefault();
                setDragOver(col.v);
              }
            }}
            onDragLeave={() => setDragOver((current) => current === col.v ? null : current)}
            onDrop={(e) => {
              setDragOver(null);
              const id = e.dataTransfer.getData(TASK_MIME);
              const task = tasks.find((item) => item.id === id);
              if (task && !task.folder_path && taskAccess(task, props).progress) onPatch(id, { status: col.v });
            }}
          >
            <header className="kanban-col-head">
              <span className="work-status-badge" data-status={col.v}
                style={{ "--work-status-color": col.color } as CSSProperties}>
                {workActivityStatusLabel(col.v)}
              </span>
              {" "}<span className="kanban-count">{items.length}</span>
            </header>
            {!items.length && <div className="kanban-empty">{t("없음")}</div>}
            {items.map((task) => {
              const frozen = taskIsReadOnly(task, readOnly); // 과거 기록·귀속 미확정 — 권한이 없는 것과 달리 표를 붙인다
              const access = taskAccess(task, props);
              const locked = !access.manage;
              const canDrag = access.progress && !task.folder_path;
              const date = task.due_date || task.derived_due;
              return (
                <article
                  key={task.id}
                  className={"kanban-card work-card" + (frozen ? " read-only" : "") + (task.archived ? " work-row-archived" : "")}
                  draggable={canDrag}
                  title={task.folder_path ? t("상태는 컷의 공유·보류·최종에 따라 자동으로 정해집니다") : undefined}
                  onPointerDownCapture={(e) => {
                    controlCard.current = e.target instanceof Element && e.target.closest("button, select") ? task.id : null;
                  }}
                  onDragStart={(e) => {
                    if (!canDrag || controlCard.current === task.id) {
                      e.preventDefault();
                      return;
                    }
                    e.dataTransfer.setData(TASK_MIME, task.id);
                    e.dataTransfer.effectAllowed = "move";
                  }}
                >
                  <header className="work-card-top">
                    <div className="kanban-card-projline">
                      <span>
                        {task.project_name && <ColorTag field="project" value={task.project_name} colorMap={colorMap} plainClass="work-card-project" />}
                      </span>
                      {!!task.creators?.length && (
                        <span className="work-creators" title={`${t("생성자")} · ${task.creators.join(", ")}`}>
                          <PersonIcon />
                          {task.creators.map((creator, index) => (
                            <span key={creator}>
                              {index > 0 && " "}
                              <ColorTag field="creator" value={creator} colorMap={colorMap} />
                            </span>
                          ))}
                        </span>
                      )}
                    </div>
                    <h3 className="kanban-card-name">
                      <ColorTag field="episode" value={task.name} colorMap={colorMap} />
                      {task.folder_path ? (
                        <WorkFolderButton task={task} colorMap={colorMap} onOpen={onOpenFolder} />
                      ) : (
                        <select
                          className="work-seq"
                          value={task.sequence || ""}
                          disabled={locked}
                          onChange={(e) => onPatch(task.id, { sequence: e.target.value })}
                          title={t("시퀀스(전역 태그)")}
                        >
                          <option value="">{t("시퀀스")}</option>
                          {seqOptions.map((sequence) => <option key={sequence} value={sequence}>{sequence}</option>)}
                        </select>
                      )}
                      {!!task.archived && (
                        <span className="work-readonly-badge work-archived-badge" title={t("보관 처리된 작업 — 보관 기록에서만 표시됩니다")}>
                          {t("보관됨")}
                        </span>
                      )}
                      {frozen && (
                        <span className="work-readonly-badge">
                          {t(task.workspace_unresolved ? "귀속 확인 필요" : "읽기 전용")}
                        </span>
                      )}
                    </h3>
                  </header>

                  <div
                    className="work-cut-drop"
                    onDragOver={(e) => {
                      if (!locked && e.dataTransfer.types.includes(GEN_MIME)) e.preventDefault();
                    }}
                    onDrop={(e) => {
                      if (locked) return;
                      const id = e.dataTransfer.getData(GEN_MIME);
                      if (id) onLinkGen(task.id, id);
                    }}
                  >
                    <CutThumbs task={task} myUid={props.myUid} thumb={thumb} disabled={disabled} readOnly={locked}
                      onUnlinkGen={onUnlinkGen} onOpenFolder={onOpenFolder} />
                  </div>

                  {task.description && <div className="work-card-desc">{task.description}</div>}
                  <div className="work-card-meta">
                    <WorkReviewCount task={task} />
                    <span title={t("사용 크레딧")}><b>{formatCredits(task.credits ?? 0)}</b> cr</span>
                    <span title={t("생성시간")}><ClockIcon /> {fmtElapsed(task.elapsed)}</span>
                  </div>
                  <footer className="work-card-footer">
                    {date ? <span title={t(task.due_date ? "마감" : "최근 생성일")}><CalendarIcon /> {date}</span> : <span />}
                    <WorkCommentCount task={task} />
                  </footer>
                </article>
              );
            })}
          </section>
        );
      })}
    </div>
  );
}
