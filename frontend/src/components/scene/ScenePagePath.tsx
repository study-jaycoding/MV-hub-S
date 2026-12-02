import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { Scene } from "../../lib/scenes";
import { ancestors, childrenOf, detachedPages, effectiveParent, hasChildren } from "../../lib/scenePages";
import { useT } from "../../lib/i18n";
import { HostConfirm } from "../common/HostConfirm";
import { buildSceneKeepPreview } from "../../lib/sceneKeep";
import { useModalFocus } from "../../lib/keyGate";
import { useEscapeClose } from "../../lib/useEscapeClose";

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

export function ScenePagePath({ scenes, scene, canEdit, onOpen, onPlace, onRename, onDelete, onCreate }: {
  scenes: Scene[]; scene: Scene; canEdit: boolean; onOpen: (id: string) => void; onPlace: (id: string) => void;
  onRename?: (id: string, name: string) => void; onDelete?: (id: string) => void; onCreate?: (parentId: string) => void;
}) {
  const t = useT(), [open, setOpen] = useState(false), [detached, setDetached] = useState<string | null>(null);
  const [deleting, setDeleting] = useState<Scene | null>(null), [renaming, setRenaming] = useState(false), [name, setName] = useState(scene.name);
  const ref = useRef<HTMLDivElement>(null), trigger = useRef<HTMLButtonElement>(null);
  const path = ancestors(scenes, scene.id), parent = effectiveParent(scenes, scene.id);
  const menuParent = parent?.id ?? scene.id;
  const pages = childrenOf(scenes, menuParent), loose = detachedPages(scenes, menuParent);
  const ownLoose = parent ? detachedPages(scenes, scene.id) : loose;
  // 판에 있는 것과 떨어진 것을 나눠 센다 — 섞어 세면 카드를 지운 페이지가 그대로 있는 것처럼 보인다(Jay 12-02)
  const countLabel = loose.length
    ? t("페이지 {n} · 떨어진 {m}").replace("{n}", String(pages.length - loose.length)).replace("{m}", String(loose.length))
    : t("페이지 {n}").replace("{n}", String(pages.length));
  const close = () => { setOpen(false); setDetached(null); setRenaming(false); trigger.current?.focus(); };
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
    for (const name of ref.current?.querySelectorAll<HTMLElement>(".scene-page-path-name, .scene-page-path > span > button") ?? [])
      name.dataset.overflow = String(name.scrollWidth > name.clientWidth);
  });
  if (!parent && !pages.length) return null;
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
    {/* 위 층은 이름을 눌러(또는 U) 간다 — ↑ 단추는 뺐다(Jay 12-02 경로 정돈 시안 v2) */}
    {parent && path.map(item => <span key={item.id}><button onClick={() => onOpen(item.id)}>{item.name}</button> / </span>)}
    <button ref={trigger} aria-expanded={open} aria-haspopup="menu" onClick={() => setOpen(!open)}>
      <span className="scene-page-path-name">{parent ? scene.name : countLabel}</span> <span className="scene-page-path-chev">▾</span></button>
    {open && <div className={`scene-page-menu${detached ? " scene-page-menu-detached" : ""}`} role="menu" aria-label={t("페이지 목록")}>
      <strong>{detached ? parent && detached === scene.id ? t("이 페이지의 떨어진 페이지 {n}").replace("{n}", String(ownLoose.length)) : t("떨어진 페이지") : t("{name}의 페이지").replace("{name}", parent?.name ?? scene.name)}</strong>
      {detached ? <>
        <p>{t("카드를 지워 판에서 빠진 페이지입니다. 내용은 그대로 있어요.")}</p>
        {detachedPages(scenes, detached).map(page => <div className="scene-page-detached-row" key={page.id}>
          <span className="scene-page-detached-preview" aria-hidden="true">{buildSceneKeepPreview(page.cards).map(([kind, x, y, w, h], i) => <span key={i} className={`scene-minimap-card k-${kind}`} style={{ position: "absolute", left: `${x / 10}%`, top: `${y / 10}%`, width: `${w / 10}%`, height: `${h / 10}%` }} />)}</span>
          <button role="menuitem" onClick={() => { close(); onOpen(page.id); }}>{page.name}<small>{t("카드 {n}").replace("{n}", String(page.cards.length))} · {t("페이지 {n}").replace("{n}", String(childrenOf(scenes, page.id).length))}</small></button>
          {canEdit && <><button disabled={detached !== scene.id} title={detached !== scene.id ? t("부모 캔버스에서 다시 놓을 수 있습니다") : undefined} onClick={() => { close(); onPlace(page.id); }}>{t("다시 놓기")}</button>
            <button disabled={hasChildren(scenes, page.id)} title={hasChildren(scenes, page.id) ? t("하위 페이지를 먼저 삭제해 주세요") : undefined} onClick={() => setDeleting(page)}>{t("삭제")}</button>
            {hasChildren(scenes, page.id) && <span className="scene-page-detached-why">{t("안에 있는 페이지({names})를 먼저 지워 주세요").replace("{names}", childrenOf(scenes, page.id).map(child => child.name).join(", "))}</span>}</>}
        </div>)}
      </> : <>
        {pages.filter(page => !loose.some(item => item.id === page.id)).map(page => <button role="menuitem" className={page.id === scene.id ? "on" : ""} key={page.id} onClick={() => { close(); onOpen(page.id); }}><span>▢ {page.name}</span><small>{t("카드 {n}").replace("{n}", String(page.cards.length))}</small></button>)}
        {canEdit && onCreate && <button role="menuitem" onClick={() => { close(); onCreate(menuParent); }}>{t("새 페이지")}</button>}
        <button role="menuitem" onClick={() => setDetached(menuParent)}>{t("떨어진 페이지 {n}").replace("{n}", String(loose.length))}</button>
        {parent && <button role="menuitem" onClick={() => setDetached(scene.id)}>{t("이 페이지의 떨어진 페이지 {n}").replace("{n}", String(ownLoose.length))}</button>}
        {canEdit && parent && <><hr /><button role="menuitem" onClick={() => setRenaming(true)}>{t("이 페이지 이름 바꾸기")}</button>
          {renaming && <form onSubmit={event => { event.preventDefault(); if (name.trim()) { onRename?.(scene.id, name.trim()); close(); } }}><input autoFocus aria-label={t("페이지 이름")} value={name} onChange={event => setName(event.target.value)} /><button>{t("저장")}</button></form>}
          <button role="menuitem" className="scene-page-delete" disabled={hasChildren(scenes, scene.id)} title={hasChildren(scenes, scene.id) ? t("하위 페이지를 먼저 삭제해 주세요") : undefined} onClick={() => setDeleting(scene)}><span>{t("이 페이지 삭제")}</span>{hasChildren(scenes, scene.id) && <small>{t("하위 페이지를 먼저 삭제해 주세요")}</small>}</button></>}
      </>}
    </div>}
    {deleting && <HostConfirm label={t("페이지 삭제")} title={deleting.name} confirmLabel={t("삭제")} onCancel={() => setDeleting(null)} onConfirm={() => { onDelete?.(deleting.id); setDeleting(null); close(); }}>{t("페이지 내용을 삭제할까요?")}</HostConfirm>}
  </div>;
}
