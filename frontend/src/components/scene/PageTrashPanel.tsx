import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import type { Scene } from "../../lib/scenes";
import { ancestors, pageParentId } from "../../lib/scenePages";
import { freezeTrashGroup, incompleteTrashMessage, trashGroupsFirst, trashMark, type TrashSelection } from "../../lib/sceneTrash";
import { buildSceneKeepPreview } from "../../lib/sceneKeep";
import { HostConfirm } from "../common/HostConfirm";
import { TrashIcon } from "../common/ViewIcons";

export function PageTrashPanel({ scenes, first, onClose, onRestore, onDelete }: {
  scenes: Scene[]; onClose: () => void;
  first?: string | null; // 목록 카드 빨간 칩으로 열면 그 캔버스 밑에서 지운 묶음이 맨 위(Jay 12-18 G2)
  onRestore: (selection: TrashSelection) => void;
  onDelete: (selections: TrashSelection[], empty: boolean) => void;
}) {
  // 묶음·경로·미리보기는 scenes·first 가 바뀔 때만 다시 계산한다 — 다른 상태(확인 창)로 다시 그릴 때마다 돌지 않게(배포 1218d 리뷰 F-06)
  const groups = useMemo(() => trashGroupsFirst(scenes, first).map(group => {
    const parent = scenes.find(scene => scene.id === pageParentId(group.root));
    return { ...group, path: parent ? [...ancestors(scenes, parent.id), parent].map(scene => scene.name).join(" / ") : "No parent",
      preview: buildSceneKeepPreview(group.root.cards) };
  }), [scenes, first]);
  const members = groups.flatMap(group => group.members);
  // 다른 캔버스 칩으로 다시 열면(first 바뀜) 그 묶음이 맨 위라 목록도 맨 위에서 시작한다(F-07)
  const listRef = useRef<HTMLDivElement>(null);
  useEffect(() => { if (listRef.current) listRef.current.scrollTop = 0; }, [first]);
  const [confirm, setConfirm] = useState<{ selections: TrashSelection[]; action: "restore" | "delete" | "empty" } | null>(null);
  const count = confirm?.selections.reduce((sum, selection) => sum + selection.ids.length, 0) ?? 0;
  const label = confirm?.action === "restore" ? "Restore" : confirm?.action === "empty" ? "Empty trash" : "Delete forever";
  // 비모달(Jay 12-03 ⑬ ③A) — 겹·모달로 올리면 판 누름·단축키가 전부 쉰다(lib/keyGate backgroundKeysBlocked). 안에서 난 키는 여기서 멈춰
  //  판 단축키(window)로 가지 않게 하고, Esc 는 초점이 안에 있을 때만 닫는다. 확인 창이 떠 있으면 그 창이 키를 맡는다.
  //  window 잡는 단계의 판 키(퀵마크)는 이 멈춤보다 먼저 돌아 data-own-keys 로 따로 거른다(lib/quickmarks)
  const onKeyDown = (event: KeyboardEvent) => {
    if (confirm) return;
    event.stopPropagation();
    if (event.key === "Escape") { event.preventDefault(); onClose(); }
  };
  return <div className="page-trash-panel" role="dialog" aria-label="Trash · Pages" tabIndex={-1} data-own-keys onKeyDown={onKeyDown} onMouseDown={event => event.stopPropagation()}>
    <header><TrashIcon /><strong>Trash · Pages {members.length}</strong><button aria-label="Close Trash" onClick={onClose}>×</button></header>
    <p>Deleted pages stay here until you empty the trash. Restore puts a page back where it was.</p>
    <div className="page-trash-list" ref={listRef}>
      {!groups.length && <p>Trash is empty.</p>}
      {groups.map(group => {
        const reason = group.incomplete.length ? incompleteTrashMessage(group.incomplete.length) : undefined;
        return <section className="page-trash-item" key={group.batch}>
          <span className="scene-page-detached-preview" aria-hidden="true">{group.preview.map(([kind, x, y, w, h], i) =>
            <span key={i} className={`scene-minimap-card k-${kind}`} style={{ position: "absolute", left: `${x / 10}%`, top: `${y / 10}%`, width: `${w / 10}%`, height: `${h / 10}%` }} />)}</span>
          <div className="page-trash-detail"><strong>{group.root.name}</strong>
            <small>{group.path} · {new Date(trashMark(group.root)!.trashedAt).toLocaleString()} · {group.members.reduce((sum, scene) => sum + scene.cards.length, 0)} nodes</small>
            {group.members.length > 1 && <ul>{group.members.filter(scene => scene.id !== group.root.id).map(scene => <li key={scene.id}>{scene.name} · {scene.cards.length} nodes</li>)}</ul>}
            <div className="page-trash-actions"><button className="page-trash-restore" onClick={() => setConfirm({ selections: [freezeTrashGroup(group)], action: "restore" })}>{group.ids.length > 1 ? `Restore all ${group.ids.length}` : "Restore"}</button>
              <button className="page-trash-delete" aria-label={`Delete forever: ${group.root.name}`} title={reason ?? "Delete forever"} disabled={!!reason} onClick={() => setConfirm({ selections: [freezeTrashGroup(group)], action: "delete" })}><TrashIcon /></button></div>
            {reason && <small className="page-trash-warning">{reason}</small>}
          </div>
        </section>;
      })}
    </div>
    <footer><span>{members.length} pages · {members.reduce((sum, scene) => sum + scene.cards.length, 0)} nodes</span>
      <button disabled={!members.length} onClick={() => setConfirm({ selections: groups.map(freezeTrashGroup), action: "empty" })}><TrashIcon />Empty trash</button></footer>
    {confirm && <HostConfirm label={label} title={label} confirmLabel={label} cancelLabel="Cancel" danger={confirm.action !== "restore"} accent={confirm.action === "restore"}
      onCancel={() => setConfirm(null)} onConfirm={() => {
        if (confirm.action === "restore") onRestore(confirm.selections[0]);
        else onDelete(confirm.selections, confirm.action === "empty");
        setConfirm(null);
      }}>{confirm.action === "restore" ? `Restore ${count} pages to where they were?` : `Delete ${count} pages forever? This cannot be undone.`}</HostConfirm>}
  </div>;
}
