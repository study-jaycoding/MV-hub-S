import { useRef, useState } from "react";
import type { Scene } from "../../lib/scenes";
import { ancestors, pageParentId } from "../../lib/scenePages";
import { freezeTrashGroup, incompleteTrashMessage, trashGroups, trashMark, type TrashSelection } from "../../lib/sceneTrash";
import { buildSceneKeepPreview } from "../../lib/sceneKeep";
import { useEscapeClose } from "../../lib/useEscapeClose";
import { useModalFocus } from "../../lib/keyGate";
import { HostConfirm } from "../common/HostConfirm";
import { TrashIcon } from "../common/ViewIcons";

export function PageTrashPanel({ scenes, onClose, onRestore, onDelete }: {
  scenes: Scene[]; onClose: () => void;
  onRestore: (selection: TrashSelection) => void;
  onDelete: (selections: TrashSelection[], empty: boolean) => void;
}) {
  const groups = trashGroups(scenes), members = groups.flatMap(group => group.members);
  const [confirm, setConfirm] = useState<{ selections: TrashSelection[]; action: "restore" | "delete" | "empty" } | null>(null);
  const ref = useRef<HTMLDivElement>(null);
  useEscapeClose(() => { if (confirm) setConfirm(null); else onClose(); });
  useModalFocus(ref);
  const count = confirm?.selections.reduce((sum, selection) => sum + selection.ids.length, 0) ?? 0;
  const label = confirm?.action === "restore" ? "Restore" : confirm?.action === "empty" ? "Empty trash" : "Delete forever";
  return <div ref={ref} className="page-trash-panel" role="dialog" aria-label="Trash · Pages" onMouseDown={event => event.stopPropagation()}>
    <header><TrashIcon /><strong>Trash · Pages {members.length}</strong><button aria-label="Close Trash" onClick={onClose}>×</button></header>
    <p>Deleted pages stay here until you empty the trash. Restore puts a page back where it was.</p>
    <div className="page-trash-list">
      {!groups.length && <p>Trash is empty.</p>}
      {groups.map(group => {
        const parent = scenes.find(scene => scene.id === pageParentId(group.root));
        const path = parent ? [...ancestors(scenes, parent.id), parent].map(scene => scene.name).join(" / ") : "No parent";
        const reason = group.incomplete.length ? incompleteTrashMessage(group.incomplete.length) : undefined;
        return <section className="page-trash-item" key={group.batch}>
          <span className="scene-page-detached-preview" aria-hidden="true">{buildSceneKeepPreview(group.root.cards).map(([kind, x, y, w, h], i) =>
            <span key={i} className={`scene-minimap-card k-${kind}`} style={{ position: "absolute", left: `${x / 10}%`, top: `${y / 10}%`, width: `${w / 10}%`, height: `${h / 10}%` }} />)}</span>
          <div className="page-trash-detail"><strong>{group.root.name}</strong>
            <small>{path} · {new Date(trashMark(group.root)!.trashedAt).toLocaleString()} · {group.members.reduce((sum, scene) => sum + scene.cards.length, 0)} nodes</small>
            {group.members.length > 1 && <ul>{group.members.filter(scene => scene.id !== group.root.id).map(scene => <li key={scene.id}>{scene.name} · {scene.cards.length} nodes</li>)}</ul>}
            <div className="page-trash-actions"><button className="page-trash-restore" onClick={() => setConfirm({ selections: [freezeTrashGroup(group)], action: "restore" })}>{group.ids.length > 1 ? `Restore all ${group.ids.length}` : "Restore"}</button>
              <button aria-label={`Delete forever: ${group.root.name}`} title={reason ?? "Delete forever"} disabled={!!reason} onClick={() => setConfirm({ selections: [freezeTrashGroup(group)], action: "delete" })}><TrashIcon /></button></div>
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
