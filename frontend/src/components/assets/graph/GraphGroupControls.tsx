// 어셋 그래프 그룹(Jay 12-04 ⑯-2, docs/status/어셋그래프_그룹막대_조절판_2026-12-04.md) — 자료 계산 · 고른 그룹 위 막대(색·이름·지우기) ·
//  알약·줄 이름 고치기 칸 · 조절판 [그룹] 칸. 카드 넣기·빼기는 화면에서 끌어 놓기라 AssetGraphView 가 맡는다.
import { useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { GraphNoteGroup, GraphNotesData } from "../../../api";
import { useT } from "../../../lib/i18n";
import { markKeyHandled } from "../../../lib/keyHandled";
import { useEscapeClose } from "../../../lib/useEscapeClose";
import { useOutsideMouseDown } from "../../../lib/useOutsideMouseDown";
import { GroupDeleteIcon, PenIcon } from "../../common/ViewIcons";
import { SceneColorPalette } from "../../scene/SceneColorPalette";
import { CANVAS_COLORS } from "../../scene/sceneColors";

export const GROUP_MAX = 50; // 서버 한도와 같다
export const GROUP_PATH_MAX = 1000; // 경로가 이보다 긴 카드는 그룹에 넣지 않는다(서버 한도)
// 새 그룹 색 = 캔버스 색 펼침 진한 줄에서 흰·회색·검정을 뺀 8색 — 아직 안 쓴 색부터 아무거나(Jay 12-04)
export const GROUP_COLOR_PICKS = CANVAS_COLORS[0].filter(color => !["#ffffff", "#8e8e93", "#000000"].includes(color));
export function randomGroupColor(groups: readonly GraphNoteGroup[], random = Math.random): string {
  const used = new Set(groups.map(group => group.color.toLowerCase()));
  const free = GROUP_COLOR_PICKS.filter(color => !used.has(color));
  const pool = free.length ? free : GROUP_COLOR_PICKS;
  return pool[Math.min(pool.length - 1, Math.floor(random() * pool.length))];
}
const hasControl = (text: string) => [...text].some(ch => { const code = ch.codePointAt(0)!; return code < 0x20 || (code >= 0x7f && code <= 0x9f); });
/** 그룹 이름 — 앞뒤 빈칸을 뺀 1~40자 · 제어 문자 없음 · 다른 그룹과 다른 이름 */
export const validGroupName = (name: string, groups: readonly GraphNoteGroup[], id?: string) => {
  const value = name.trim();
  return !!value && [...value].length <= 40 && !hasControl(value) && !groups.some(group => group.id !== id && group.name.trim() === value);
};
/** 카드를 그룹에 넣는다(groupId) · 뺀다(null) — 다른 그룹에 있던 카드는 옮겨진다(한 카드 = 한 그룹) */
export function assignCards(data: GraphNotesData, ids: readonly string[], groupId: string | null): GraphNotesData {
  const moved = new Set(ids);
  const kept = Object.entries(data.members ?? {}).filter(([id]) => !moved.has(id));
  return { ...data, members: Object.fromEntries(groupId ? [...kept, ...ids.map(id => [id, groupId])] : kept) };
}
/** 넣어도(빼도) 바뀌는 것이 없나 — 이미 그 그룹(그룹 없음)인 카드만 놓았다 */
export const sameMembership = (data: GraphNotesData, ids: readonly string[], groupId: string | null) =>
  ids.every(id => (Object.prototype.hasOwnProperty.call(data.members ?? {}, id) ? data.members![id] : null) === groupId);
export const updateGroup = (data: GraphNotesData, group: GraphNoteGroup): GraphNotesData =>
  ({ ...data, groups: (data.groups ?? []).map(item => item.id === group.id ? group : item) });
/** 그룹 지우기 — 카드는 그대로(그 그룹 표만 뗀다) */
export const deleteGroup = (data: GraphNotesData, id: string): GraphNotesData => ({
  ...data, groups: (data.groups ?? []).filter(group => group.id !== id),
  members: Object.fromEntries(Object.entries(data.members ?? {}).filter(([, groupId]) => groupId !== id)),
});
export function createGroup(data: GraphNotesData, name: string, ids: readonly string[]): { data: GraphNotesData; id: string } {
  const groups = data.groups ?? [];
  const group = { id: crypto.randomUUID(), name: name.trim(), color: randomGroupColor(groups) };
  return { id: group.id, data: assignCards({ ...data, groups: [...groups, group] }, ids, group.id) };
}

/** 조절판·막대가 부르는 일 — 부모(AssetGraphView)가 지금 자료로 한다. chain = 직접 고르기로 끄는 동안 되돌리기 한 칸 */
export interface GroupOps {
  create: (name: string) => void;
  recolor: (id: string, color: string, chain?: string) => void;
  chainEnd: () => void;
  rename: (id: string, name: string) => void;
  remove: (id: string) => void;
  select: (id: string) => void;
  startRename: (id: string) => void;
}

/** 이름 고치기 칸 — 알약 안·조절판 줄 안. Enter = 저장(틀린 이름이면 그대로 둔다) · 바깥 누름 = 저장(틀리면 취소) · Esc = 취소. 판 단축키로 새지 않는다. */
export function GroupNameInput({ group, groups, onSave, onCancel }: {
  group: GraphNoteGroup; groups: readonly GraphNoteGroup[]; onSave: (name: string) => void; onCancel: () => void;
}) {
  const t = useT(), ref = useRef<HTMLInputElement>(null), done = useRef(false);
  const [value, setValue] = useState(group.name);
  useLayoutEffect(() => { ref.current?.focus({ preventScroll: true }); ref.current?.select(); }, []);
  const finish = (save: boolean) => {
    if (done.current) return true;
    const name = value.trim();
    if (save && !validGroupName(name, groups, group.id)) return false;
    done.current = true;
    if (save && name !== group.name) onSave(name); else onCancel();
    return true;
  };
  const stop = (event: { stopPropagation: () => void }) => event.stopPropagation();
  // 글자 폭만큼 넓어진다 — 겹쳐 둔 안 보이는 같은 글자(data-value, CSS)가 칸 폭을 정한다
  return <span className="agv-name-edit" data-value={value}>
    <input ref={ref} aria-label={t("그룹 이름")} maxLength={40} value={value} aria-invalid={!validGroupName(value, groups, group.id)}
      onChange={event => setValue(event.target.value)} onBlur={() => { if (!finish(true)) finish(false); }}
      onKeyDown={event => {
        event.stopPropagation();
        if (event.key === "Enter" && !event.nativeEvent.isComposing) { event.preventDefault(); finish(true); }
        else if (event.key === "Escape") { event.preventDefault(); markKeyHandled(event.nativeEvent); finish(false); }
      }}
      onPointerDown={stop} onMouseDown={stop} onClick={stop} onDoubleClick={stop} onContextMenu={stop} />
  </span>;
}

/** 고른 그룹 알약 위 막대(캔버스 그룹 막대 모양) — [● ▾ 색][✎ 이름] | [🗑 그룹 지우기 · 카드는 그대로]. 색 펼침은 막대 위로 연다. */
export function GraphGroupBar({ group, left, top, renaming, ops }: { group: GraphNoteGroup; left: number; top: number; renaming: boolean; ops: GroupOps }) {
  const t = useT(), wrapRef = useRef<HTMLDivElement>(null), chain = useRef("");
  const [open, setOpen] = useState(false);
  const close = () => setOpen(false);
  useEscapeClose(close, open, true, true);
  useOutsideMouseDown(wrapRef, close, open);
  const color = group.color.toLowerCase();
  // 누름이 판으로 가지 않게(AssetGraphView 의 누름 제외 목록) · 초점은 판에 둔다(판 단축키가 그대로 듣게, 줌 막대와 같다)
  return <div className="scene-object-toolbar agv-groupbar" style={{ left, top }} role="toolbar" aria-label={t("그룹")}
    onMouseDown={event => event.preventDefault()} onDoubleClick={event => event.stopPropagation()} onContextMenu={event => event.preventDefault()}>
    <div ref={wrapRef} className="scene-group-colorwrap">
      <button type="button" className="scene-group-color" title={t("색 바꾸기")} aria-label={t("색 바꾸기")} aria-expanded={open}
        onClick={() => { chain.current = `group-color:${group.id}:${Date.now()}`; setOpen(value => !value); }}><span style={{ background: color }} />▾</button>
      {open && <SceneColorPalette label={t("그룹")} value={color} customValue={color}
        onPick={next => { if (next) ops.recolor(group.id, next); close(); }}
        onCustom={next => ops.recolor(group.id, next.toLowerCase(), chain.current)} onCustomEnd={ops.chainEnd} />}
    </div>
    <button type="button" className={renaming ? "on" : ""} title={t("이름 바꾸기")} aria-label={t("이름 바꾸기")} onClick={() => { close(); ops.startRename(group.id); }}><PenIcon /></button>
    <span className="scene-minimap-sep" />
    <button type="button" className="danger" title={t("그룹 지우기 · 카드는 그대로")} aria-label={t("그룹 지우기 · 카드는 그대로")} onClick={() => ops.remove(group.id)}><GroupDeleteIcon /></button>
  </div>;
}

/** 조절판 [그룹] 칸(묶기 = 그룹일 때) — [새 그룹 이름][만들기] · 그룹 줄 = [● 색][이름][✎] … [수][🗑](✎·🗑 는 마우스·초점이 있는 줄만).
 *  만들기 = 고른 카드를 새 그룹에(없으면 빈 그룹), 색은 아무거나. 줄 누르기 = 그 알약 고르기. 색 펼침은 조절판보다 넓어 판 밖(화면 고정)에 연다. */
export function GraphGroupPanel({ groups, counts, ops }: { groups: readonly GraphNoteGroup[]; counts: ReadonlyMap<string, number>; ops: GroupOps }) {
  const t = useT(), blockRef = useRef<HTMLDivElement>(null), paletteRef = useRef<HTMLDivElement>(null), chain = useRef("");
  const [name, setName] = useState(""), [editing, setEditing] = useState<string | null>(null);
  const [palette, setPalette] = useState<{ id: string; top: number; right: number } | null>(null);
  const closePalette = () => setPalette(null);
  useEscapeClose(closePalette, !!palette, true, true);
  useOutsideMouseDown(paletteRef, closePalette, !!palette, blockRef);
  const canMake = groups.length < GROUP_MAX && validGroupName(name, groups);
  const make = () => { if (!canMake) return; ops.create(name); setName(""); };
  const shown = palette && groups.find(group => group.id === palette.id);
  return <div ref={blockRef} className="agv-groups">
    <div className="agv-groups-head">{t("그룹 {n}").replace("{n}", String(groups.length))}</div>
    <form className="agv-groups-make" onSubmit={event => { event.preventDefault(); make(); }}>
      <input aria-label={t("새 그룹 이름")} placeholder={t("새 그룹 이름")} maxLength={40} value={name}
        onChange={event => setName(event.target.value)} onKeyDown={event => event.stopPropagation()} />
      <button type="submit" disabled={!canMake}>{t("만들기")}</button>
    </form>
    {groups.length > 0 && <div className="agv-groups-list">
      {groups.map(group => <div key={group.id} className="agv-grow" data-group-row={group.id} onClick={() => { closePalette(); ops.select(group.id); }}>
        <button type="button" className="gd" style={{ background: group.color }} title={t("색 바꾸기")} aria-label={`${group.name} ${t("색 바꾸기")}`}
          aria-expanded={palette?.id === group.id}
          onClick={event => {
            event.stopPropagation();
            if (palette?.id === group.id) { closePalette(); return; }
            const row = event.currentTarget.closest<HTMLElement>(".agv-grow")!.getBoundingClientRect();
            chain.current = `group-color:${group.id}:${Date.now()}`;
            setPalette({ id: group.id, top: row.bottom + 6, right: window.innerWidth - row.right });
          }} />
        {editing === group.id
          ? <GroupNameInput group={group} groups={groups} onSave={next => { setEditing(null); ops.rename(group.id, next); }} onCancel={() => setEditing(null)} />
          : <span className="nm" title={group.name} onDoubleClick={() => { closePalette(); setEditing(group.id); }}>{group.name}</span>}
        {editing !== group.id && <button type="button" className="ga" title={t("이름 바꾸기")} aria-label={t("이름 바꾸기")}
          onClick={event => { event.stopPropagation(); closePalette(); setEditing(group.id); }}><PenIcon /></button>}
        <span className="sp" />
        <em>{counts.get(`grp:${group.id}`) ?? 0}</em>
        <button type="button" className="ga dn" title={t("그룹 지우기 · 카드는 그대로")} aria-label={t("그룹 지우기 · 카드는 그대로")}
          onClick={event => { event.stopPropagation(); closePalette(); ops.remove(group.id); }}><GroupDeleteIcon /></button>
      </div>)}
    </div>}
    {shown && palette && createPortal(<div ref={paletteRef} className="agv-group-palette" style={{ top: palette.top, right: palette.right }}
      onMouseDown={event => event.preventDefault()}>
      <SceneColorPalette label={t("그룹")} value={shown.color.toLowerCase()} customValue={shown.color.toLowerCase()}
        onPick={next => { if (next) ops.recolor(shown.id, next); closePalette(); }}
        onCustom={next => ops.recolor(shown.id, next.toLowerCase(), chain.current)} onCustomEnd={ops.chainEnd} />
    </div>, document.body)}
  </div>;
}
