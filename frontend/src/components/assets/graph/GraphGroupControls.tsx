import { useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { GraphNoteGroup, GraphNotesData } from "../../../api";
import { useT } from "../../../lib/i18n";
import { useEscapeClose } from "../../../lib/useEscapeClose";
import { useOutsideMouseDown } from "../../../lib/useOutsideMouseDown";
import { clampMenuPosition } from "../../../lib/folderContextMenu";

const COLORS = ["#e2e8f0", "#57c78a", "#7aa2f7", "#f5c542", "#ef8a5a", "#a78bfa", "#4fd1c5", "#f472b6"];
export type GroupMenu = { id: string; x: number; y: number };
type Props = {
  data: GraphNotesData;
  visible: string[];
  picked: string[];
  position: { left: number; top: number } | null;
  menu: GroupMenu | null;
  onMenu: (menu: GroupMenu | null) => void;
  onClose: () => void;
  onChange: (data: GraphNotesData, assigned?: boolean) => void;
};
const validName = (name: string, groups: GraphNoteGroup[], id?: string) =>
  !!name.trim() && [...name.trim()].length <= 40 && !groups.some(group => group.id !== id && group.name.trim() === name.trim());

function Colors({ value, onChange }: { value: string; onChange: (color: string) => void }) {
  const t = useT();
  return <div className="agv-group-colors" role="group" aria-label={t("색 바꾸기")}>
    {COLORS.map(color => <button key={color} type="button" title={color} aria-label={color} aria-pressed={value.toLowerCase() === color}
      style={{ background: color }} onClick={() => onChange(color)} />)}
  </div>;
}

function GroupMenuControls({ group, groups, menu, onClose, onUpdate, onDelete }: {
  group: GraphNoteGroup; groups: GraphNoteGroup[]; menu: GroupMenu; onClose: () => void;
  onUpdate: (group: GraphNoteGroup) => void; onDelete: () => void;
}) {
  const t = useT(), ref = useRef<HTMLDivElement>(null);
  const [renaming, setRenaming] = useState(false), [name, setName] = useState(group.name);
  useEscapeClose(() => { if (renaming) { setRenaming(false); setName(group.name); } else onClose(); }, true, true, true);
  useOutsideMouseDown(ref, onClose);
  const saveName = () => { if (validName(name, groups, group.id)) { onUpdate({ ...group, name: name.trim() }); onClose(); } };
  const position = clampMenuPosition(menu.x, menu.y, window.innerWidth, window.innerHeight, 240, 200);
  return createPortal(<div ref={ref} className="agv-groupmenu" style={position} role="dialog" aria-label={t("그룹 편집")}
    onPointerDown={e => e.stopPropagation()} onMouseDown={e => e.stopPropagation()} onClick={e => e.stopPropagation()}
    onDoubleClick={e => e.stopPropagation()} onContextMenu={e => { e.preventDefault(); e.stopPropagation(); }} onKeyDown={e => e.stopPropagation()}>
    {renaming ? <form onSubmit={e => { e.preventDefault(); saveName(); }}>
      <input autoFocus aria-label={t("그룹 이름")} maxLength={40} value={name} onChange={e => setName(e.target.value)} />
      <button type="submit" disabled={!validName(name, groups, group.id)}>{t("이름 바꾸기")}</button>
    </form> : <button onClick={() => setRenaming(true)}>{t("이름 바꾸기")}</button>}
    <span>{t("색 바꾸기")}</span>
    <Colors value={group.color} onChange={color => { onUpdate({ ...group, color }); onClose(); }} />
    <button className="danger" onClick={() => { onDelete(); onClose(); }}>{t("그룹 지우기")}</button>
  </div>, document.body);
}

export function GraphGroupControls({ data, visible, picked, position, menu, onMenu, onClose, onChange }: Props) {
  const t = useT(), ref = useRef<HTMLDivElement>(null);
  const toggleRef = useRef<HTMLButtonElement | null>(null);
  useLayoutEffect(() => {
    toggleRef.current = ref.current?.closest(".agv")?.querySelector<HTMLButtonElement>("[data-graph-group-toggle]") ?? null;
  }, [position]);
  const [name, setName] = useState(""), [color, setColor] = useState(COLORS[0]), [longPath, setLongPath] = useState(false);
  const groups = data.groups ?? [], members = data.members ?? {};
  const selected = picked.filter(id => visible.includes(id));
  const eligible = selected.filter(id => [...id].length <= 1000);
  const current = menu && groups.find(group => group.id === menu.id);
  useEscapeClose(onClose, !!position && !current, true, true);
  useOutsideMouseDown(ref, onClose, !!position && !current, toggleRef);
  const assign = (id: string, nextGroups = groups) => {
    setLongPath(eligible.length !== selected.length);
    if (!eligible.length) return;
    onChange({ ...data, groups: nextGroups, members: { ...members, ...Object.fromEntries(eligible.map(key => [key, id])) } }, true);
  };
  const create = () => {
    if (!selected.length || groups.length >= 50 || !validName(name, groups)) return;
    if (!eligible.length) { setLongPath(true); return; }
    const group = { id: crypto.randomUUID(), name: name.trim(), color: color.toLowerCase() };
    assign(group.id, [...groups, group]); setName("");
  };
  return <>
    {position && <div ref={ref} className="agv-grouppop" style={position} role="dialog" aria-label={t("그룹")}
      onPointerDown={e => e.stopPropagation()} onMouseDown={e => e.stopPropagation()} onClick={e => e.stopPropagation()}
      onDoubleClick={e => e.stopPropagation()} onKeyDown={e => e.stopPropagation()}>
      <header>{selected.length ? t("고른 카드 {n}장 → 그룹").replace("{n}", String(selected.length)) : t("카드를 고르면 그룹에 넣을 수 있습니다")}</header>
      <div className="agv-group-list">{groups.map(group => <button key={group.id} className="agv-group-row" aria-disabled={!selected.length}
        onClick={() => { if (selected.length) assign(group.id); }}
        onContextMenu={e => { e.preventDefault(); e.stopPropagation(); onMenu({ id: group.id, x: e.clientX, y: e.clientY }); }}>
        <i style={{ background: group.color }} /><span>{group.name}</span><em>{visible.filter(id => Object.prototype.hasOwnProperty.call(members, id) && members[id] === group.id).length}</em>
      </button>)}</div>
      <form onSubmit={e => { e.preventDefault(); create(); }}>
        <input aria-label={t("그룹 이름")} placeholder={t("그룹 이름")} maxLength={40} value={name} onChange={e => setName(e.target.value)} />
        <Colors value={color} onChange={setColor} />
        <button type="submit" disabled={!selected.length || !validName(name, groups) || groups.length >= 50}>{t("새 그룹 만들고 넣기")}</button>
      </form>
      <button disabled={!selected.some(id => Object.prototype.hasOwnProperty.call(members, id))}
        onClick={() => onChange({ ...data, groups, members: Object.fromEntries(Object.entries(members).filter(([id]) => !selected.includes(id))) })}>{t("그룹에서 빼기")}</button>
      {longPath && <p role="status">{t("경로가 1000자를 넘는 카드는 그룹에 넣지 않았습니다")}</p>}
    </div>}
    {current && menu && <GroupMenuControls key={current.id} group={current} groups={groups} menu={menu} onClose={() => onMenu(null)}
      onUpdate={group => onChange({ ...data, groups: groups.map(g => g.id === group.id ? group : g), members })}
      onDelete={() => onChange({ ...data, groups: groups.filter(g => g.id !== current.id), members: Object.fromEntries(Object.entries(members).filter(([, id]) => id !== current.id)) })} />}
  </>;
}
