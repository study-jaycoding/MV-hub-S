import { trashMoveMembers } from "../../lib/sceneTrash";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { Scene } from "../../lib/scenes";
import { ancestors, childrenOf, detachedPages, effectiveParent, hasChildren } from "../../lib/scenePages";
import { useT } from "../../lib/i18n";
import { HostConfirm } from "../common/HostConfirm";
import { buildSceneKeepPreview } from "../../lib/sceneKeep";
import { useModalFocus } from "../../lib/keyGate";
import { useEscapeClose } from "../../lib/useEscapeClose";
import { CanvasToolIcon, GenCountIcon, LinkOffIcon, NodeCountIcon, PenIcon, StepIcon, TrashIcon } from "../common/ViewIcons";

// 노드·생성(·페이지) 수 — 글자 없이 아이콘과 숫자(Jay 12-02 시안 B, 목록 카드 정보와 같은 아이콘)
function PageStats({ scenes, page, withPages = false }: { scenes: Scene[]; page: Scene; withPages?: boolean }) {
  const gens = page.cards.filter(card => card.kind === "generation" || card.kind === "comfy" || card.kind === "kt").length;
  return <span className="scene-page-stats">
    <span title="Nodes"><NodeCountIcon /><b>{page.cards.length}</b></span>
    <span title="Generations"><GenCountIcon /><b>{gens}</b></span>
    {withPages && <span title="Pages inside" className="scene-page-inside"><CanvasToolIcon kind="page" /><b>{childrenOf(scenes, page.id).length}</b> inside</span>}
  </span>;
}

export function PageDeleteBlocked({ scenes, scene, onClose, onOpen }: { scenes: Scene[]; scene: Scene; onClose: () => void; onOpen: (id: string) => void }) {
  const t = useT(), children = childrenOf(scenes, scene.id);
  const boxRef = useRef<HTMLDivElement>(null);
  useEscapeClose(onClose);
  useModalFocus(boxRef);
  return createPortal(<>
    <div className="scene-del-catcher" onMouseDown={event => { event.preventDefault(); onClose(); }} />
    <div ref={boxRef} className="manage-float host-exit-confirm" role="alertdialog" aria-modal="true" aria-label={t("캔버스 삭제 불가")}>
      <header className="admin-head"><span className="admin-title">{t("{name}을 지울 수 없습니다").replace("{name}", scene.name)}</span></header>
      <div className="admin-body">
        <p className="host-exit-text">{t("안에 페이지가 있습니다. 가장 안쪽 페이지부터 지운 뒤 다시 지워 주세요.")}
          {children.map(child => <span className="scene-page-blocked-row" key={child.id}><button onClick={() => { onClose(); onOpen(child.id); }}>{child.name}</button>{childrenOf(scenes, child.id).map(page => <span key={page.id}> · {page.name}</span>)}</span>)}
        </p>
        <div className="host-exit-actions"><button type="button" className="settings-action" autoFocus onClick={onClose}>{t("확인")}</button></div>
      </div>
    </div>
  </>, document.body);
}

export function PageTrashConfirm({ scenes, scene, onConfirm, onCancel }: { scenes: Scene[]; scene: Scene; onConfirm: () => void; onCancel: () => void }) {
  const [members] = useState(() => trashMoveMembers(scenes, scene.id));
  const inside = Math.max(0, members.length - 1);
  return <HostConfirm label="Move to Trash" title="Move to Trash" confirmLabel="Move to Trash" cancelLabel="Cancel" danger={false} accent onConfirm={onConfirm} onCancel={onCancel}>
    {inside ? `'${scene.name}' and the ${inside} pages inside go to Trash. You can restore them from Trash.` : `'${scene.name}' goes to Trash. You can restore it from Trash.`}
    {inside > 0 && <span className="page-trash-confirm-list">{members.map(member => <span key={member.id} style={{ paddingLeft: Math.max(0, ancestors(scenes, member.id).length - ancestors(scenes, scene.id).length) * 16 }}>{member.name}</span>)}</span>}
  </HostConfirm>;
}

export function ScenePagePath({ scenes, scene, canEdit, onOpen, onPlace, onRename, onDelete, onCreate }: {
  scenes: Scene[]; scene: Scene; canEdit: boolean; onOpen: (id: string) => void; onPlace: (id: string) => void;
  onRename?: (id: string, name: string) => void; onDelete?: (id: string) => void; onCreate?: (parentId: string) => void;
}) {
  // 열린 메뉴 — "path" = 경로 ▾(같은 층), "inner" = 페이지 안 'Pages' ▾(이 페이지 안, Jay 12-02 N2)
  const [open, setOpen] = useState<"path" | "inner" | false>(false), [detached, setDetached] = useState<string | null>(null);
  const [deleting, setDeleting] = useState<Scene | null>(null), [renaming, setRenaming] = useState(false), [name, setName] = useState(scene.name);
  const ref = useRef<HTMLDivElement>(null), trigger = useRef<HTMLButtonElement>(null), innerTrigger = useRef<HTMLButtonElement>(null);
  const path = ancestors(scenes, scene.id), parent = effectiveParent(scenes, scene.id);
  const menuParent = parent?.id ?? scene.id;
  const pages = childrenOf(scenes, menuParent), loose = detachedPages(scenes, menuParent);
  const ownLoose = parent ? detachedPages(scenes, scene.id) : loose;
  // 판에 있는 것과 떨어진 것을 나눠 센다 — 섞어 세면 카드를 지운 페이지가 그대로 있는 것처럼 보인다(Jay 12-02)
  //  이 단추·메뉴 글자는 한국어 화면에서도 영어(Jay 12-02 페이지 메뉴 시안 — 목록 카드 ⋮ 메뉴와 같은 방식)
  const placed = pages.filter(page => !loose.some(item => item.id === page.id));
  // 페이지 숫자 단추(Jay 12-03 시안 ⑥-9 ③-a) — 경로 판 밑 줄. 아이콘(▾ 없음) 옆 같은 줄에 숫자: 라임 = 놓인 페이지 수, 주황 = 떨어진 수(0이면 없음, 둘이면 사이에 /),
  //  놓인 것이 0이면 아이콘 흐리게. 평소엔 작고 흐리게, 마우스를 올리거나 열리면 또렷하게(CSS).
  //  맨 위 캔버스에선 이 단추가 같은 층 메뉴("path"), 페이지 안에선 이 페이지 안 메뉴("inner") · 뜻은 마우스를 올리면(title)
  const countButton = (kind: "path" | "inner", placedCount: number, looseCount: number) => {
    const label = `Pages ${placedCount}${looseCount ? ` · Detached ${looseCount}` : ""}`;
    return <button ref={kind === "path" ? trigger : innerTrigger} className="scene-page-pages-btn" aria-label={label} title={label}
      aria-expanded={open === kind} aria-haspopup="menu" onClick={() => { setDetached(null); setOpen(open === kind ? false : kind); }}>
      <span className="scene-page-pages-in">
        <span className={`scene-page-pages-ico${placedCount ? "" : " dim"}`}><CanvasToolIcon kind="page" /></span>
        {placedCount || looseCount ? <span className="scene-page-cap" aria-hidden="true">
          {placedCount ? <span className="scene-page-num">{placedCount}</span> : null}
          {placedCount && looseCount ? <span className="scene-page-sep">/</span> : null}
          {looseCount ? <span className="scene-page-num loose">{looseCount}</span> : null}</span> : null}</span></button>;
  };
  // 페이지 안의 페이지 — 있으면 경로 판 밑에 배지 단추(Jay 12-02 N2 → 12-03 ⑥-3)
  const inner = parent ? childrenOf(scenes, scene.id) : [];
  const innerPlaced = inner.filter(page => !ownLoose.some(item => item.id === page.id));
  // 메뉴가 보이는 층 — 경로 ▾ 는 같은 층(menuParent), 'Pages' ▾ 는 이 페이지 안
  const menuFor = open === "inner" ? scene.id : menuParent;
  const menuPlaced = open === "inner" ? innerPlaced : placed, menuLoose = open === "inner" ? ownLoose : loose;
  const close = () => { const from = open; setOpen(false); setDetached(null); setRenaming(false); (from === "inner" ? innerTrigger : trigger).current?.focus(); };
  useEffect(() => { setOpen(false); setDetached(null); setRenaming(false); setName(scene.name); }, [scene.id, scene.name]);
  useEffect(() => {
    if (!open) return;
    const outside = (event: MouseEvent) => { if (!ref.current?.contains(event.target as Node)) { setOpen(false); trigger.current?.focus(); } };
    ref.current?.querySelector<HTMLElement>("[role=menu] button")?.focus();
    document.addEventListener("mousedown", outside);
    return () => document.removeEventListener("mousedown", outside);
  }, [open]);
  // 넘치는 이름만 끝을 흐리게 한다(글자 끝 '…' 대신) — 짧은 이름 끝 글자까지 흐려지지 않게 그릴 때마다 잰다
  useLayoutEffect(() => {
    for (const name of ref.current?.querySelectorAll<HTMLElement>(".scene-page-path-name, .scene-page-path-bar > span > button") ?? [])
      name.dataset.overflow = String(name.scrollWidth > name.clientWidth);
  });
  if (!parent && !pages.length) return null;
  // 경로 ▾·배지 단추 ▾ 가 함께 쓰는 메뉴 — 연 단추가 든 줄 바로 밑에 붙는다
  const menu = open && <div className={`scene-page-menu${detached ? " scene-page-menu-detached" : ""}`} role="menu" aria-label="Pages">
      <strong>{detached ? parent && detached === scene.id ? "Detached in this page" : "Detached pages" : <>Pages in <b>{open === "inner" ? scene.name : parent?.name ?? scene.name}</b></>}</strong>
      {detached ? <>
        <p>Removed from the board when its card was deleted. The content is kept.</p>
        {detachedPages(scenes, detached).map(page => <div className="scene-page-detached-row" key={page.id}>
          <span className="scene-page-detached-preview" aria-hidden="true">{buildSceneKeepPreview(page.cards).map(([kind, x, y, w, h], i) => <span key={i} className={`scene-minimap-card k-${kind}`} style={{ position: "absolute", left: `${x / 10}%`, top: `${y / 10}%`, width: `${w / 10}%`, height: `${h / 10}%` }} />)}</span>
          <button role="menuitem" onClick={() => { close(); onOpen(page.id); }}>{page.name}<small><PageStats scenes={scenes} page={page} withPages /></small></button>
          {canEdit && <><button className="scene-page-detached-action" aria-label="Place again" disabled={detached !== scene.id} title={detached !== scene.id ? "You can place it again from its parent canvas" : "Place again"} onClick={() => { close(); onPlace(page.id); }}><CanvasToolIcon kind="undo" /></button>
            <button className="scene-page-detached-action trash" aria-label={`Move to Trash: ${page.name}`} title="Move to Trash" onClick={() => setDeleting(page)}><TrashIcon /></button></>}
        </div>)}
      </> : <>
        {menuPlaced.map(page => <button role="menuitem" className={page.id === scene.id ? "on" : ""} key={page.id} onClick={() => { close(); onOpen(page.id); }}>
          <CanvasToolIcon kind="page" /><span className="scene-page-menu-name">{page.name}</span>
          {/* 안에 하위 페이지가 생기면 노드·생성 다음에 페이지 아이콘 + 수(Jay 12-02) */}
          <PageStats scenes={scenes} page={page} withPages={hasChildren(scenes, page.id)} /></button>)}
        {!!menuPlaced.length && <hr />}
        {canEdit && onCreate && <button role="menuitem" onClick={() => { close(); onCreate(menuFor); }}><StepIcon plus size={15} stroke={2} /><span className="scene-page-menu-name">New page</span></button>}
        <button role="menuitem" onClick={() => setDetached(menuFor)}><LinkOffIcon /><span className="scene-page-menu-name">Detached pages</span><span className="scene-page-pill">{menuLoose.length}</span></button>
        {parent && open === "path" && <button role="menuitem" onClick={() => setDetached(scene.id)}><LinkOffIcon /><span className="scene-page-menu-name">Detached in this page</span><span className="scene-page-pill">{ownLoose.length}</span></button>}
        {canEdit && parent && open === "path" && <><hr /><button role="menuitem" onClick={() => setRenaming(true)}><PenIcon /><span className="scene-page-menu-name">Rename this page</span></button>
          {renaming && <form onSubmit={event => { event.preventDefault(); if (name.trim()) { onRename?.(scene.id, name.trim()); close(); } }}><input autoFocus aria-label="Page name" value={name} onChange={event => setName(event.target.value)} /><button>Save</button></form>}
          <button role="menuitem" className="scene-page-delete" onClick={() => setDeleting(scene)}>
            <TrashIcon /><span className="scene-page-menu-name">Delete this page</span></button></>}
      </>}
    </div>;
  return <div ref={ref} className="scene-page-path" onMouseDown={event => event.stopPropagation()} onDoubleClick={event => event.stopPropagation()} onKeyDown={event => {
    event.stopPropagation();
    if (event.key === "Escape") { event.preventDefault(); close(); }
    if (open && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
      event.preventDefault();
      const items = [...event.currentTarget.querySelectorAll<HTMLButtonElement>("[role=menu] button:not(:disabled)")];
      const index = items.indexOf(document.activeElement as HTMLButtonElement);
      items[(index + (event.key === "ArrowDown" ? 1 : -1) + items.length) % items.length]?.focus();
    }
  }}>
    {/* 위 줄 = 경로 판(페이지 안일 때만). 경로 맨 앞 아이콘은 뺐다 — 밑 배지 단추와 같은 아이콘이 두 번이면 다시 경로처럼 읽힌다(⑥-2 공통) · 위 층은 이름을 눌러(또는 U) 간다 */}
    {parent && <div className="scene-page-path-bar">
      {path.map(item => <span key={item.id}><button onClick={() => onOpen(item.id)}>{item.name}</button> / </span>)}
      <button ref={trigger} aria-expanded={open === "path"} aria-haspopup="menu" onClick={() => { setDetached(null); setOpen(open === "path" ? false : "path"); }}>
        <span className="scene-page-path-name">{scene.name}</span> <span className="scene-page-path-chev">▾</span></button>
      {open === "path" && menu}
    </div>}
    {/* 밑 줄 = 숫자 배지 단추 — 맨 위 캔버스는 이것만, 페이지 안은 안에 든 페이지가 있을 때만 */}
    {(!parent || inner.length > 0) && <div className="scene-page-pages">
      {parent ? countButton("inner", innerPlaced.length, ownLoose.length) : countButton("path", placed.length, loose.length)}
      {open === (parent ? "inner" : "path") && menu}
    </div>}
    {deleting && <PageTrashConfirm scenes={scenes} scene={deleting} onCancel={() => setDeleting(null)} onConfirm={() => { onDelete?.(deleting.id); setDeleting(null); close(); }} />}
  </div>;
}
