import { pageParentId } from "../../lib/scenePages";
// 씬 선택/추가 바 — 구성 탭 상단. 씬을 전환/추가/이름변경/삭제하고, **끌어서 순서를 바꾸고**,
// **우클릭으로 그 캔버스의 워크스페이스를 지정**한다(Jay 2026-09-11).
// 계보(히스토리) 뷰는 고정 탭이 아니라 정보팝업 '⧉ 히스토리'·미리보기 '구성에서 보기'로만 진입
// (activeId=null 상태 — 그때는 어떤 씬 탭도 켜지지 않는다).
// 탭 폴더(Jay 2026-11-11): '+' 우클릭 [씬 추가 · 폴더 추가]. 탭을 폴더 위에 끌어 놓으면 들어가고, 폴더를 눌러 연 목록에서
//  끌어 탭 줄에 놓으면 그 자리로 돌아온다(넣고 빼는 단추는 없다). 목록 안에서 위아래로 끌면 폴더 안 순서가 바뀐다.
//  보는 탭이 폴더 안이면 폴더 칸과 붙은 한 알약으로 보인다(A안). 폴더 규칙은 lib/sceneWorkspace 의 탭 폴더 절.
//
// 탭 줄·폴더 목록·창 사이 이동은 브라우저 끌어놓기 하나로 처리한다(Jay 2026-11-25 J3).
import { Fragment, useEffect, useLayoutEffect, useRef, useState, type DragEvent, type ReactNode } from "react";
import { dataTransferHasFiles, filesFromDataTransfer, referenceMediaTypeFromFile } from "../../lib/media";
import type { Scene } from "../../lib/scenes";
import { hasChildren, hasPageCards, isOrphan, PAGE_EXPORT_MESSAGE, rootOf, topLevelScenes } from "../../lib/scenePages";
import { PageDeleteBlocked, PageTrashConfirm } from "./ScenePagePath";
import {
  dropIndexAt,
  normalizeSceneWorkspace,
  normalizeTabFolder,
  sceneDimmed,
  sceneTabTitle,
  shortSceneName,
  sceneWorkspaceLabel,
  sceneWorkspaceMissing,
  tabRowItems,
  type SceneMove,
  type SceneWorkspace,
  type TabFolder,
  type TabFolderOp,
  type TabRowItem,
} from "../../lib/sceneWorkspace";
import { STORAGE_KEYS } from "../../lib/storageKeys";
import { useEscapeClose } from "../../lib/useEscapeClose";
import { cachedWorkspaceOptions } from "../../lib/workspaceOptionsCache";
import { HostConfirm } from "../common/HostConfirm";
import { WorkspaceMark } from "../common/WorkspaceMark";
import { ChevronIcon, GridIcon, StepIcon } from "../common/ViewIcons";
import { useTabStrip } from "../../lib/useTabStrip";
import { NodeTip } from "./NodeTip";
import { SceneIoButtons, type SceneIoAction } from "./SceneIoButtons";
import { SceneNameInput, SceneTipName } from "./SceneNameInput";
import { SceneWorkspaceMenu, type SceneMenuTarget } from "./SceneWorkspaceMenu";
import type { WorkspaceContext } from "../../types";
import { hasSceneTabDrag, readSceneTabDrag, sceneTabDragData, SCENE_TAB_MIME, type SceneWindowContext, type SceneWindowOpenResult } from "../../lib/popupWindows";
import { t } from "../../lib/i18n";
import { getAccountNamespace } from "../../lib/accountScope";

const FOLDER_EDGE = 0.2; // 폴더 칸 양 끝 이 비율은 '앞·뒤 자리', 가운데만 '폴더에 넣기'
const BAR_SLACK = 8; // 폴더 목록에서 끈 탭은 탭 줄(± 이만큼) 안에 놓아야 돌아온다 — 밖이면 취소
const LIST_SLACK = 6; // 폴더 목록 위·아래 끝에서 이만큼 벗어나도 목록 안 순서 바꾸기로 본다

interface Props {
  scenes: Scene[];
  activeId: string | null; // null = 계보(히스토리) 뷰
  workspaceContext: WorkspaceContext;
  /** false = 이동 거절(Comfy 연결 실행 중·다른 창 소유 등) */
  onSelect: (id: string | null) => boolean | void;
  onAdd: () => void;
  onRename: (id: string, name: string) => void;
  onDelete: (id: string) => void;
  onReorder: (move: SceneMove) => void;
  onTabFolder?: (op: TabFolderOp) => boolean | void; // false면 저장 거절 — 목록을 닫거나 빈 폴더 표시를 바꾸지 않는다
  onAssignWorkspace: (sceneId: string, workspace: SceneWorkspace | null) => void;
  onWheelTab?: (sceneId: string) => void; // 탭 휠 클릭 → App 이 그 캔버스를 별도 창으로(Jay 12-02, 전엔 탭 밑 씬 패널)
  tabActions?: SceneIoAction[]; // 탭 설명 창의 단추(Jay 2026-11-02)
  onTabAction?: (sceneId: string, action: SceneIoAction) => void;
  backupOnly?: number; // DB 백업에만 있는 씬 수(0 이면 '가져오기'를 숨긴다)
  onImportBackup?: () => void;
  saveFailing?: boolean; // 캔버스가 저장소에 확정되지 못하고 있다 — 그동안 '저장 안 됨'을 계속 띄운다
  onExportAll?: () => void; // 지금 상태 전체를 파일로 내려받는다
  backupSkippedIds?: ReadonlySet<string>; // DB 백업에서 빠진 씬(5MB 초과 — Jay 결정 7A)
  // 탭 줄에 놓은 파일(미디어 첫 장) — '어떻게 만들었나'(히스토리)를 새 탭으로 연다(Jay 2026-11-23). 판에 놓으면 레퍼런스다.
  onDropFile?: (file: File) => void;
  detachedIds?: ReadonlySet<string>;
  fixedScene?: boolean;
  onFocusScene?: (sceneId: string) => void;
  onDetachScene?: (sceneId: string, screenX: number, screenY: number) => Promise<SceneWindowOpenResult>;
  onAttachScene?: (context: SceneWindowContext, beforeId?: string | null) => Promise<boolean>;
  // 탭 줄 맨 앞 목록 단추 — 누르면 목록, 목록에서 누르면 보던 캔버스로(Jay 12-02 'B 탭 줄만'). 씬별 창엔 주지 않는다.
  listView?: { on: boolean; onChange: (list: boolean) => boolean | void };
}

type FolderItem = Extract<TabRowItem, { kind: "folder" }>;

// 탭 설명 창이 뜬 요소의 씬 — 탭 단추일 때만(탭 안 '백업 안 됨' 표식은 설명만)
const tipSceneId = (element: HTMLElement) =>
  element.classList.contains("scene-tab") ? element.closest<HTMLElement>("[data-scene-tab]")?.dataset.sceneTab : undefined;

const BACKUP_SKIPPED_TITLE = "5MB 를 넘어 이 PC 의 DB 백업에서 빠졌습니다 — 카드를 줄이면 다시 백업됩니다. 설정의 [전체 내보내기]로 따로 받아 두세요.";

// 폴더마다 마지막으로 연 탭 {폴더 id: 씬 id} — 이 브라우저에만(다른 탭을 골라도 폴더 칸 옆에 남기는 편의). 못 읽거나 못 써도 이 창에서는 그대로 돈다.
function readShownTabs(): Record<string, string> {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(STORAGE_KEYS.tabFolderShown) || "{}");
    if (!value || typeof value !== "object" || Array.isArray(value)) return {};
    return Object.fromEntries(Object.entries(value).filter((entry): entry is [string, string] => typeof entry[1] === "string"));
  } catch {
    return {};
  }
}
function writeShownTabs(value: Record<string, string>) {
  try {
    localStorage.setItem(STORAGE_KEYS.tabFolderShown, JSON.stringify(value));
  } catch {
    // 저장 공간이 막혀도 이 창의 화면 값은 그대로 — 새로 고치면 그 폴더 옆이 빌 뿐이다
  }
}

// 탭 줄에서 닫은 캔버스(Jay 12-02) — 지우지 않고 이 PC 의 탭 줄에서만 뺀다. 목록 화면에서 열면 다시 탭으로.
function readClosedTabs(): Set<string> {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(STORAGE_KEYS.closedTabs) || "[]");
    return new Set(Array.isArray(value) ? value.filter((id): id is string => typeof id === "string") : []);
  } catch {
    return new Set();
  }
}
const readCloseNoAsk = () => { try { return localStorage.getItem(STORAGE_KEYS.tabCloseNoAsk) === "1"; } catch { return false; } };
function writeStored(key: string, value: string) {
  try {
    localStorage.setItem(key, value);
  } catch {
    // 저장이 막혀도 이 창에선 그대로 — 새로 고치면 닫은 탭이 다시 보이거나 다시 물을 뿐이다
  }
}

const newFolderId = () =>
  typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
    ? crypto.randomUUID()
    : `f${Date.now().toString(36)}${Math.random().toString(36).slice(2)}`;

function FolderIcon() {
  return (
    <svg className="scene-tab-icon" viewBox="0 0 16 16" aria-hidden="true">
      <path d="M1.75 4.25a1 1 0 0 1 1-1h3.1l1.5 1.6h5.9a1 1 0 0 1 1 1v6.4a1 1 0 0 1-1 1H2.75a1 1 0 0 1-1-1z" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" />
    </svg>
  );
}

function CanvasIcon() {
  return (
    <svg className="scene-tab-icon" viewBox="0 0 16 16" aria-hidden="true">
      <g fill="none" stroke="currentColor" strokeWidth="1.4">
        <rect x="1.75" y="2.25" width="12.5" height="11.5" rx="2" />
        <rect x="4" y="5" width="3" height="3" rx=".7" />
        <rect x="9" y="8.5" width="3" height="3" rx=".7" />
        <path d="M7 6.5h1.5v3.5H9" />
      </g>
    </svg>
  );
}

// 탭 줄의 작은 떠 있는 메뉴('+' 우클릭 · 폴더 우클릭 · 폴더 안 목록) — 바깥 누름·Esc 로 닫히고, 화면 밖으로 나가지 않게 자리를 맞춘다.
//  ignore = 바깥 누름으로 치지 않을 요소(폴더 목록의 그 폴더 칸 — 닫았다 바로 다시 여는 것을 막는다).
function FloatingMenu({ x, y, label, ignore, onClose, onHover, children }: { x: number; y: number; label: string; ignore?: string; onClose: () => void; onHover?: (inside: boolean) => void; children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState({ left: x, top: y });
  useLayoutEffect(() => {
    const element = ref.current;
    if (!element) return;
    setPos({
      left: Math.max(8, Math.min(x, window.innerWidth - element.offsetWidth - 8)),
      top: Math.max(8, Math.min(y, window.innerHeight - element.offsetHeight - 8)),
    });
  }, [x, y]);
  useEffect(() => {
    const onDown = (event: MouseEvent) => {
      const target = event.target as Element | null;
      if (ref.current?.contains(target) || (ignore && target?.closest?.(ignore))) return;
      onClose();
    };
    document.addEventListener("mousedown", onDown, true);
    return () => document.removeEventListener("mousedown", onDown, true);
  }, [ignore, onClose]);
  useEscapeClose(onClose, true, true, true);
  return (
    <div ref={ref} className="scene-tab-menu" role="menu" aria-label={label} style={pos}
      onMouseEnter={onHover && (() => onHover(true))} onMouseLeave={onHover && (() => onHover(false))}>
      {children}
    </div>
  );
}

// 이름 뒤 호박색 '백업 안 됨' — 누르는 동작은 없다(탭 누름 그대로). 이 표시 때문에 이름이 잘리면 '⚠' 하나만 둔다. 한 번 줄이면 그 이름 동안
//  그대로 — 줄이면 이름이 다시 들어가 늘였다 줄였다 깜빡이지 않게.
function BackupSkippedBadge({ name }: { name: string }) {
  const ref = useRef<HTMLSpanElement>(null);
  const [narrowFor, setNarrowFor] = useState<string | null>(null);
  const narrow = narrowFor === name;
  useLayoutEffect(() => {
    if (narrow) return;
    const label = ref.current?.previousElementSibling;
    if (label && label.scrollWidth > label.clientWidth) setNarrowFor(name);
  });
  return (
    <span ref={ref} className="scene-tab-backup" title={BACKUP_SKIPPED_TITLE} aria-label="백업 안 됨">
      {narrow ? "⚠" : "백업 안 됨"}
    </span>
  );
}

// 캔버스 삭제 확인(Ctrl+× ) — 앱 확인창(common/HostConfirm). 저장된 카드·연결까지 지운다. 화면 글자는 '캔버스'(Jay 12-02 — 씬은 내부 이름).
function SceneDeleteConfirm({ name, onConfirm, onCancel }: { name: string; onConfirm: () => void; onCancel: () => void }) {
  return (
    <HostConfirm label="캔버스 삭제" title="🗑 캔버스 삭제" confirmLabel="삭제" onConfirm={onConfirm} onCancel={onCancel}>
      '{name}' 캔버스를 삭제할까요?
      <br />
      이 캔버스의 카드·연결이 모두 사라집니다.
    </HostConfirm>
  );
}

// 캔버스 닫기 확인(× ) — 지우지 않고 탭 줄에서만 뺀다는 것을 본문에 쓰고, 단추는 빨강이 아닌 라임(Jay 12-02 시안).
function SceneCloseConfirm({ name, onConfirm, onCancel }: { name: string; onConfirm: (noAsk: boolean) => void; onCancel: () => void }) {
  const [noAsk, setNoAsk] = useState(false);
  return (
    <HostConfirm label="캔버스 닫기" title={<><CloseTabIcon />캔버스 닫기</>} confirmLabel="닫기" danger={false} accent
      onConfirm={() => onConfirm(noAsk)} onCancel={onCancel}>
      '{name}' 캔버스를 탭에서 닫을까요?
      <br />
      지우지 않습니다. 목록에서 다시 엽니다.
      <label className="scene-close-noask">
        <input type="checkbox" checked={noAsk} onChange={(event) => setNoAsk(event.target.checked)} />
        다음부터 묻지 않기
      </label>
    </HostConfirm>
  );
}

function CloseTabIcon() {
  return <svg className="scene-close-icon" viewBox="0 0 16 16" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round">
    <rect x="2" y="2" width="12" height="12" rx="2.5" /><path d="m6 6 4 4m0-4-4 4" />
  </svg>;
}

interface DragState {
  sceneId: string | null; // 끄는 탭(폴더를 끌면 null)
  folderId: string | null; // 끄는 폴더(폴더째 옮기기)
  fromList: boolean; // 폴더 안 목록에서 끌기 시작 — 탭 줄 밖에 놓으면 취소
  active: boolean;
  // 놓을 자리를 **줄 칸의 열쇠**(t:씬 id · f:폴더 id)로 들고 있는다(숫자 인덱스가 아니라) — 끌고 있는 동안 다른 창이
  // 씬을 지우면 같은 인덱스가 다른 자리를 뜻하게 된다(코덱스 P2). null = 맨 뒤, undefined = 놓을 곳 없음.
  dropBeforeKey: string | null | undefined;
  dropFolderId: string | null; // 폴더 칸 가운데에 놓는다 = 그 폴더에 넣기
  listBeforeId: string | null | undefined; // 폴더 목록 안에 놓는다 = 폴더 안 순서(이 씬 앞, null = 폴더 맨 끝)
}

const ownKey = (drag: DragState) => (drag.folderId ? `f:${drag.folderId}` : `t:${drag.sceneId}`);

// 창 밖·dropEffect none은 떼기 후보다. Esc 취소는 dragend 뒤 keyup으로 확인한다.
export function shouldTearOff(dropEffect: string, screenX: number, screenY: number): boolean {
  return dropEffect === "none" && (screenX < window.screenX || screenY < window.screenY
    || screenX >= window.screenX + window.outerWidth || screenY >= window.screenY + window.outerHeight);
}

function WindowIcon() {
  return <svg className="scene-tab-icon" viewBox="0 0 16 16" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.5">
    <rect x="1.5" y="5.5" width="9" height="9" rx="1.5" /><path d="M5.5 5.5V3a1.5 1.5 0 0 1 1.5-1.5h6A1.5 1.5 0 0 1 14.5 3v6a1.5 1.5 0 0 1-1.5 1.5h-2.5" />
  </svg>;
}

export function SceneBar({
  scenes,
  activeId,
  workspaceContext,
  onSelect,
  onAdd,
  onRename,
  onDelete,
  onReorder,
  onTabFolder,
  onAssignWorkspace,
  onWheelTab,
  tabActions,
  onTabAction,
  backupOnly = 0,
  onImportBackup,
  saveFailing = false,
  onExportAll,
  backupSkippedIds,
  onDropFile,
  detachedIds,
  fixedScene = false,
  onFocusScene,
  onDetachScene,
  onAttachScene,
  listView,
}: Props) {
  // 파일을 탭 줄 위로 끄는 중 — 줄이 받는 자리로 빛나고 끝에 새 탭 자리가 보인다(Jay 2026-11-23 시안). dragover 는 멈춰 있어도 계속 오므로
  //  끊기고 잠깐 지나면 끈다(dragleave 는 탭 사이를 지날 때마다 와서 믿을 수 없다).
  const [fileOver, setFileOver] = useState(false);
  const fileOverTimer = useRef<number | null>(null);
  const endFileOver = () => {
    if (fileOverTimer.current !== null) window.clearTimeout(fileOverTimer.current);
    fileOverTimer.current = null;
    setFileOver(false);
  };
  useEffect(() => () => { if (fileOverTimer.current !== null) window.clearTimeout(fileOverTimer.current); }, []);
  const fileDrop = onDropFile ? {
    onDragOver: (event: DragEvent) => {
      if (!dataTransferHasFiles(event.dataTransfer)) return; // 파일만 받는다 — 받지 않으면 전역 지킴이가 '놓을 수 없음'
      event.preventDefault();
      event.dataTransfer.dropEffect = "copy";
      setFileOver(true);
      if (fileOverTimer.current !== null) window.clearTimeout(fileOverTimer.current);
      fileOverTimer.current = window.setTimeout(endFileOver, 160);
    },
    onDrop: (event: DragEvent) => {
      if (!dataTransferHasFiles(event.dataTransfer)) return;
      event.preventDefault();
      endFileOver();
      // 그림·영상·오디오 가운데 첫 장만 — 탭이 여러 개 열리지 않게. 판에 놓기와 같은 미디어 판별(글·PDF·씬 파일은 건너뛴다, Codex 리뷰 01a20662)
      const file = filesFromDataTransfer(event.dataTransfer).find((item) => referenceMediaTypeFromFile(item));
      if (file) onDropFile(file);
    },
  } : {};
  const [drag, setDrag] = useState<DragState | null>(null);
  const [menu, setMenu] = useState<SceneMenuTarget | null>(null);
  const [deleteId, setDeleteId] = useState<string | null>(null); // 삭제 확인창의 씬
  const deleting = deleteId ? scenes.find((scene) => scene.id === deleteId) : undefined; // 그사이 다른 창이 지웠으면 닫는다
  const [closeId, setCloseId] = useState<string | null>(null); // 닫기 확인창의 캔버스
  const closing = closeId ? scenes.find((scene) => scene.id === closeId) : undefined;
  const [closedTabs, setClosedTabs] = useState(readClosedTabs);
  const setTabClosed = (id: string, closed: boolean) => {
    const next = readClosedTabs(); // 다른 창이 적은 값 위에 얹는다
    if (closed) next.add(id);
    else next.delete(id);
    writeStored(STORAGE_KEYS.closedTabs, JSON.stringify([...next]));
    setClosedTabs(next);
  };
  // Ctrl 을 누르는 동안 × = 삭제(빨강), 평소 = 닫기(초록) — Jay 12-02
  const [ctrlHeld, setCtrlHeld] = useState(false);
  useEffect(() => {
    if (fixedScene) return;
    const onKey = (event: KeyboardEvent) => { if (event.key === "Control") setCtrlHeld(event.type === "keydown"); };
    const onBlur = () => setCtrlHeld(false); // 창을 떠나면 keyup 이 안 온다
    window.addEventListener("keydown", onKey, true);
    window.addEventListener("keyup", onKey, true);
    window.addEventListener("blur", onBlur);
    return () => {
      window.removeEventListener("keydown", onKey, true);
      window.removeEventListener("keyup", onKey, true);
      window.removeEventListener("blur", onBlur);
    };
  }, [fixedScene]);
  const [editingId, setEditingId] = useState<string | null>(null); // 더블클릭으로 이름을 고치는 탭
  // 탭 폴더 — 빈 폴더는 씬에 담을 곳이 없어 이 창의 화면 상태에만 둔다(새로 고치면 사라진다, 탭을 넣으면 씬에 남는다).
  const [emptyFolders, setEmptyFolders] = useState<TabFolder[]>([]);
  const [addMenu, setAddMenu] = useState<{ x: number; y: number } | null>(null);
  // '+' 에 마우스를 올리면 메뉴(Jay 2026-12-02) — 나가면 잠깐 뒤 닫는다: '+' 와 메뉴 사이 틈을 지나 메뉴로 옮겨 갈 수 있게
  const addLeaveTimer = useRef<number | null>(null);
  const hoverAdd = (inside: boolean) => {
    if (addLeaveTimer.current !== null) window.clearTimeout(addLeaveTimer.current);
    addLeaveTimer.current = inside ? null : window.setTimeout(() => setAddMenu(null), 250);
  };
  useEffect(() => () => { if (addLeaveTimer.current !== null) window.clearTimeout(addLeaveTimer.current); }, []);
  const [folderMenu, setFolderMenu] = useState<{ folder: TabFolder; x: number; y: number } | null>(null);
  const [openFolder, setOpenFolder] = useState<{ id: string; x: number; y: number } | null>(null);
  const [editingFolderId, setEditingFolderId] = useState<string | null>(null);
  // 폴더마다 마지막으로 연 탭 — 그 폴더 밖 탭을 골라도 폴더 칸 옆에 회색 알약으로 남는다(Jay 2026-11-11)
  const [shownTabs, setShownTabs] = useState(readShownTabs);
  const highlightedId = fixedScene || !activeId ? activeId : rootOf(scenes, activeId)?.id;
  const activeFolderId = normalizeTabFolder(scenes.find((scene) => scene.id === highlightedId)?.tabFolder)?.id;
  useEffect(() => {
    if (fixedScene || !highlightedId || !activeFolderId || shownTabs[activeFolderId] === highlightedId) return;
    const next = { ...readShownTabs(), [activeFolderId]: highlightedId }; // 다른 창이 적은 폴더 값을 덮지 않게 저장본 위에 얹는다
    writeShownTabs(next);
    setShownTabs(next);
  }, [highlightedId, activeFolderId, shownTabs, fixedScene]);
  // 닫은 캔버스를 다시 보게 되면 탭으로 — 보는 캔버스가 닫힌 것으로 바뀌었거나 목록 화면에서 돌아왔을 때만 본다.
  //  열기 길(목록·페이지·검색 등)을 하나하나 고치지 않으려고 여기 한 곳에서. 보던 탭을 닫는 순간엔 둘 다 그대로라 되살아나지 않는다.
  const listing = !!listView?.on;
  useEffect(() => {
    if (!fixedScene && !listing && highlightedId && readClosedTabs().has(highlightedId)) setTabClosed(highlightedId, false);
  }, [highlightedId, listing, fixedScene]); // eslint-disable-line react-hooks/exhaustive-deps -- setTabClosed 는 저장본을 읽어 쓴다
  // 닫은 캔버스와 그 페이지(하위)는 탭 줄에 없다
  const openScenes = closedTabs.size ? scenes.filter(scene => !closedTabs.has(rootOf(scenes, scene.id)?.id ?? scene.id)) : scenes;
  const items: TabRowItem[] = fixedScene ? scenes.filter(scene => scene.id === activeId).map(scene => ({ kind: "tab", key: `t:${scene.id}`, scene })) : tabRowItems(openScenes, activeId, emptyFolders, shownTabs);
  if (!fixedScene) for (const scene of topLevelScenes(scenes)) {
    if (!detachedIds?.has(scene.id) || items.some(item => item.kind === "tab" && item.scene.id === scene.id)) continue;
    const folderId = normalizeTabFolder(scene.tabFolder)?.id;
    let index = items.findIndex(item => item.kind === "folder" && item.folder.id === folderId) + 1;
    while (items[index]?.kind === "tab" && normalizeTabFolder((items[index] as Extract<TabRowItem, { kind: "tab" }>).scene.tabFolder)?.id === folderId) index += 1;
    items.splice(index, 0, { kind: "tab", key: `t:${scene.id}`, scene });
  }
  const openItem = openFolder ? items.find((item): item is FolderItem => item.kind === "folder" && item.folder.id === openFolder.id) : undefined;
  const barRef = useRef<HTMLDivElement>(null);
  // 탭 줄 넘김(Jay 12-02) — 탭은 가로로 도는 칸에, 가려진 쪽에 ‹ ›, 좁을 땐 폴더 아이콘만, 넘치는 이름만 끝 흐림('…' 대신)
  const scrollRef = useRef<HTMLDivElement>(null);
  const strip = useTabStrip(scrollRef, [highlightedId, editingId, editingFolderId, detachedIds?.size, fileOver,
    ...items.map(item => `${item.key}:${item.kind === "tab" ? item.scene.name : item.folder.name}`)].join("\n"), highlightedId);
  const itemRefs = useRef(new Map<string, HTMLElement>()); // 줄 칸 열쇠 → 요소(탭은 .scene-tab-wrap, 폴더는 칸 단추)
  const listRowRefs = useRef(new Map<string, HTMLElement>()); // 열린 폴더 목록의 씬 id → 줄
  const suppressClickRef = useRef(false); // 드래그 직후의 합성 클릭 한 번을 삼킨다
  const suppressTimerRef = useRef<number | undefined>(undefined); // 그 억제를 푸는 예약(releaseSuppression) — 새 누름이 거둔다
  const dragRef = useRef<DragState | null>(null);
  const dragImageRef = useRef<HTMLElement | null>(null);
  const [attachBeforeKey, setAttachBeforeKey] = useState<string | null | undefined>(undefined);
  const attachTimerRef = useRef<number | undefined>(undefined);
  const [retry, setRetry] = useState<{ sceneId: string; screenX: number; screenY: number } | null>(null);
  const attemptRef = useRef(0);
  const cancelTearOffRef = useRef<(() => void) | null>(null);
  const account = getAccountNamespace();
  useEffect(() => { cancelTearOffRef.current?.(); setRetry(null); attemptRef.current += 1; }, [account]);
  useEffect(() => {
    if (!retry) return;
    const timer = window.setTimeout(() => setRetry(null), 12000);
    const dismiss = (event: Event) => {
      if ((event.target as Element)?.closest?.("[data-scene-retry]")) return;
      setRetry(null); attemptRef.current += 1;
    };
    document.addEventListener("mousedown", dismiss, true); document.addEventListener("keydown", dismiss, true);
    return () => { window.clearTimeout(timer); document.removeEventListener("mousedown", dismiss, true); document.removeEventListener("keydown", dismiss, true); };
  }, [retry]);
  useEffect(() => () => {
    cancelTearOffRef.current?.();
    dragImageRef.current?.remove(); window.clearTimeout(suppressTimerRef.current); window.clearTimeout(attachTimerRef.current);
    attemptRef.current += 1;
  }, []);
  // 끄는 동안 칸 위치는 안 바뀐다(움직이는 건 삽입선뿐). 포인터가 움직일 때마다 모든 칸을
  // 다시 재면 탭이 많을수록 레이아웃 계산이 쌓이므로, 드래그가 시작될 때 한 번만 재서 쓴다.
  // 그 사이 칸 수가 달라지면(다른 창이 추가·삭제) 버리고 다시 잰다.
  const dragRectsRef = useRef<DOMRect[] | null>(null);
  // 워크스페이스 이름은 캐시에서 현재 값을 쓴다(관리자가 이름을 바꿔도 맞게 보이도록).
  const [options, setOptions] = useState(() => cachedWorkspaceOptions());
  useEffect(() => {
    // 메뉴가 목록을 받아 캐시를 채우면 탭 이름도 따라 갱신되게 — 가벼운 폴링 대신 메뉴 닫힘에 맞춰 읽는다.
    if (!menu) setOptions(cachedWorkspaceOptions());
  }, [menu]);

  const setRef = (map: Map<string, HTMLElement>, key: string) => (element: HTMLElement | null) => {
    if (element) map.set(key, element);
    else map.delete(key);
  };
  const setItemRef = (key: string) => setRef(itemRefs.current, key);
  const folderItem = (folderId: string | null | undefined) =>
    items.find((item): item is FolderItem => item.kind === "folder" && item.folder.id === folderId);
  // 그 칸 앞에 놓는다 = 이 씬 앞으로. 폴더 칸 앞 = 그 폴더 첫 탭 앞(빈 폴더는 줄 맨 뒤에 있으니 맨 뒤). undefined = 그 칸이 사라짐.
  const beforeIdOf = (key: string | null): string | null | undefined => {
    if (key === null) return null;
    const item = items.find((candidate) => candidate.key === key);
    if (!item) return undefined;
    return item.kind === "tab" ? item.scene.id : item.members[0]?.id ?? null;
  };
  // 폴더에 넣을 때는 그 폴더 마지막 탭 바로 뒤로 옮긴다 — 폴더 자리 = 첫 탭 자리라, 앞쪽 탭을 넣어도 폴더가 튀지 않게.
  const afterFolder = (item: FolderItem, movingId: string): string | null => {
    const last = item.members[item.members.length - 1];
    if (!last) return null;
    const at = scenes.findIndex((scene) => scene.id === last.id);
    return scenes.slice(at + 1).find((scene) => scene.id !== movingId)?.id ?? null;
  };
  const rememberEmpty = (folder: TabFolder) =>
    setEmptyFolders((previous) =>
      previous.some((item) => item.id === folder.id) ? previous.map((item) => (item.id === folder.id ? folder : item)) : [...previous, folder],
    );
  // 마지막 탭을 빼면 폴더가 사라지지 않게 빈 폴더로 남긴다(이 창 안에서 — 다시 넣을 수 있게).
  const keepIfLast = (folder: TabFolder | undefined, sceneId: string) => {
    const item = folderItem(folder?.id);
    if (item && item.members.length === 1 && item.members[0].id === sceneId) rememberEmpty(item.folder);
  };

  const commitDrop = (current: DragState) => {
    if (current.folderId) {
      // 폴더째 옮기기 — 제자리(자기 칸·자기 폴더 바로 뒤의 보는 탭)는 건너뛴다
      if (current.dropBeforeKey === undefined || current.dropBeforeKey === ownKey(current)) return;
      const target = current.dropBeforeKey === null ? null : items.find((item) => item.key === current.dropBeforeKey);
      if (target === undefined || (target?.kind === "tab" && target.inFolder?.id === current.folderId)) return;
      const beforeId = beforeIdOf(current.dropBeforeKey);
      if (beforeId === undefined) return;
      onTabFolder?.({ type: "moveFolder", folderId: current.folderId, beforeId });
      return;
    }
    const sceneId = current.sceneId;
    const scene = sceneId ? scenes.find((candidate) => candidate.id === sceneId) : undefined;
    if (!sceneId || !scene) return;
    const from = normalizeTabFolder(scene.tabFolder);
    if (current.listBeforeId !== undefined) {
      // 폴더 목록 안에 놓았다 = 폴더 안 순서(제자리는 연산이 null 로 거른다)
      if (from) onTabFolder?.({ type: "order", folderId: from.id, id: sceneId, beforeId: current.listBeforeId });
      return;
    }
    if (current.dropFolderId) {
      const target = folderItem(current.dropFolderId);
      if (!target || from?.id === target.folder.id || !onTabFolder) return; // 자기 폴더 위 = 그대로
      const moved = onTabFolder({ type: "put", id: sceneId, folder: target.folder, beforeId: afterFolder(target, sceneId) }) !== false;
      if (moved) keepIfLast(from, sceneId);
      return moved;
    }
    if (current.dropBeforeKey === undefined) return;
    if (current.dropBeforeKey === ownKey(current) && !current.fromList) return; // 자기 앞 = 제자리
    const beforeId = beforeIdOf(current.dropBeforeKey);
    if (beforeId === undefined) return;
    if (from && onTabFolder && !detachedIds?.has(sceneId)) {
      // 폴더 안 탭을 줄에 놓았다 = 폴더에서 빼서 그 자리로
      const moved = onTabFolder({ type: "put", id: sceneId, folder: null, beforeId }) !== false;
      if (moved) keepIfLast(from, sceneId);
      return moved;
    }
    if (beforeId === sceneId) return;
    onReorder({ id: sceneId, beforeId });
  };

  const endDrag = (commit: boolean) => {
    const current = dragRef.current;
    // 같은 묶음에 뒤따른 사건이 끝난 끌기를 다시 켜지 않게 바로 비운다.
    dragRef.current = null;
    setDrag(null);
    dragRectsRef.current = null;
    if (!current?.active) return;
    // Esc 뒤 단추를 놓기 전에 억제가 풀리지 않게, 해제는 drop·dragend에서 예약한다.
    suppressClickRef.current = true;
    if (commit) {
      const leftFolder = commitDrop(current);
      if (current.fromList && leftFolder) setOpenFolder(null);
    }
  };

  const nearBar = (x: number, y: number) => {
    const rect = barRef.current?.getBoundingClientRect();
    return !!rect && x >= rect.left - BAR_SLACK && x <= rect.right + BAR_SLACK && y >= rect.top - BAR_SLACK && y <= rect.bottom + BAR_SLACK;
  };

  const locateDrop = (current: DragState, x: number, y: number): DragState => {
    // 폴더 목록 안 = 폴더 안 순서 바꾸기. 목록은 짧아 움직일 때마다 잰다.
    if (current.fromList && openItem) {
      const rows = openItem.members.map((scene) => listRowRefs.current.get(scene.id)?.getBoundingClientRect());
      const first = rows[0];
      const last = rows[rows.length - 1];
      if (first && last && rows.every(Boolean) && x >= first.left && x <= first.right
        && y >= first.top - LIST_SLACK && y <= last.bottom + LIST_SLACK) {
        const at = rows.findIndex((row) => !!row && y < (row.top + row.bottom) / 2);
        return { ...current, active: true, dropBeforeKey: undefined, dropFolderId: null, listBeforeId: at < 0 ? null : openItem.members[at].id };
      }
    }
    let rects = dragRectsRef.current;
    if (!rects || rects.length !== items.length) {
      rects = items
        .map((item) => itemRefs.current.get(item.key)?.getBoundingClientRect())
        .filter((rect): rect is DOMRect => !!rect);
      dragRectsRef.current = rects;
    }
    if (rects.length !== items.length) {
      dragRectsRef.current = null; // 목록이 바뀌는 중 — 이번 이동은 건너뛰고 다음에 다시 잰다
      return current;
    }
    const measured = rects;
    // 폴더 칸 가운데 = 그 폴더에 넣기. 폴더를 끌 때는 넣지 않는다(폴더 안 폴더 없음).
    const folderAt = current.folderId || (current.sceneId && detachedIds?.has(current.sceneId))
      ? -1
      : items.findIndex((item, index) => {
          if (item.kind !== "folder") return false;
          const rect = measured[index];
          const edge = (rect.right - rect.left) * FOLDER_EDGE;
          return x >= rect.left + edge && x <= rect.right - edge && y >= rect.top && y <= rect.bottom;
        });
    let dropBeforeKey: string | null | undefined;
    let dropFolderId: string | null = null;
    if (folderAt >= 0) dropFolderId = (items[folderAt] as FolderItem).folder.id;
    else if (!current.fromList || nearBar(x, y)) {
      let index = dropIndexAt(measured, x, y);
      // 폴더 칸에 붙은 보는 탭 앞 = 한 덩어리 안 — 덩어리 뒤로 민다(끄는 것이 그 탭 자신이면 제자리로 둔다)
      const at = items[index];
      if (at?.kind === "tab" && at.inFolder && at.scene.id !== current.sceneId) index += 1;
      dropBeforeKey = items[index]?.key ?? null;
    }
    return { ...current, active: true, dropBeforeKey, dropFolderId, listBeforeId: undefined };
  };

  // 놓기에 딸린 click을 한 번 거른 뒤 푼다. 새 누름은 기다리지 않고 억제를 거둔다.
  const releaseSuppression = () => {
    window.clearTimeout(suppressTimerRef.current);
    suppressTimerRef.current = window.setTimeout(() => {
      suppressClickRef.current = false;
    }, 0);
  };

  const detach = async (sceneId: string, screenX: number, screenY: number) => {
    const attempt = ++attemptRef.current;
    setRetry(null);
    try {
      const result = await onDetachScene?.(sceneId, screenX, screenY);
      if (result && !result.ok && result.reason !== "elsewhere" && attempt === attemptRef.current && account === getAccountNamespace()) setRetry({ sceneId, screenX, screenY });
    } catch { if (attempt === attemptRef.current && account === getAccountNamespace()) setRetry({ sceneId, screenX, screenY }); }
  };
  const scheduleDetach = (sceneId: string, screenX: number, screenY: number) => {
    cancelTearOffRef.current?.();
    const onKeyUp = (event: KeyboardEvent) => { if (event.key === "Escape") cancel(); };
    const cancel = () => {
      window.clearTimeout(timer); window.removeEventListener("keyup", onKeyUp, true);
      window.removeEventListener("dragstart", cancel, true);
      cancelTearOffRef.current = null;
    };
    // 실측 keyup은 91~149ms 뒤 도착했다. 키를 오래 누르는 경우도 기다리도록 400ms 여유를 둔다.
    const timer = window.setTimeout(() => { cancel(); void detach(sceneId, screenX, screenY); }, 400);
    window.addEventListener("keyup", onKeyUp, true);
    window.addEventListener("dragstart", cancel, true);
    cancelTearOffRef.current = cancel;
  };
  const dragHandlers = (source: { sceneId?: string; folderId?: string; fromList?: boolean }) => ({
    draggable: true,
    onDragStart: (event: DragEvent<HTMLElement>) => {
      event.stopPropagation();
      window.clearTimeout(suppressTimerRef.current);
      suppressClickRef.current = true;
      setRetry(null); attemptRef.current += 1;
      const next: DragState = { sceneId: source.sceneId ?? null, folderId: source.folderId ?? null, fromList: !!source.fromList,
        active: true, dropBeforeKey: undefined, dropFolderId: null, listBeforeId: undefined };
      dragRef.current = next; setDrag(next); dragRectsRef.current = null;
      event.dataTransfer.effectAllowed = "move";
      event.dataTransfer.setData(source.sceneId ? SCENE_TAB_MIME : "application/x-mvhub-tab-folder",
        source.sceneId ? sceneTabDragData(source.sceneId) : source.folderId!);
      const image = document.createElement("div"); image.className = "scene-tab-drag-image";
      const title = document.createElement("span"); title.textContent = scenes.find(scene => scene.id === source.sceneId)?.name ?? folderItem(source.folderId)?.folder.name ?? "";
      const board = document.createElement("div"); board.className = "scene-tab-drag-board";
      image.append(title, board); document.body.appendChild(image); dragImageRef.current = image;
      event.dataTransfer.setDragImage(image, 18, 16);
      window.setTimeout(() => image.remove(), 0);
    },
    onDragEnd: (event: DragEvent<HTMLElement>) => {
      event.stopPropagation();
      const current = dragRef.current;
      endDrag(false); releaseSuppression(); dragImageRef.current?.remove();
      if (current?.sceneId && !current.fromList && !fixedScene && !detachedIds?.has(current.sceneId) && onDetachScene
        && shouldTearOff(event.dataTransfer.dropEffect, event.screenX, event.screenY)) scheduleDetach(current.sceneId, event.screenX, event.screenY);
    },
  });
  const attachKeyAt = (x: number, y: number) => {
    const rects = items.map(item => itemRefs.current.get(item.key)?.getBoundingClientRect());
    if (!rects.every((rect): rect is DOMRect => !!rect)) return undefined;
    let index = dropIndexAt(rects, x, y);
    if (items[index]?.kind === "tab" && (items[index] as Extract<TabRowItem, { kind: "tab" }>).inFolder) index += 1;
    return items[index]?.key ?? null;
  };
  const onDragOver = (event: DragEvent) => {
    const current = dragRef.current;
    if (current) {
      event.preventDefault(); event.stopPropagation(); event.dataTransfer.dropEffect = "move";
      const next = locateDrop(current, event.clientX, event.clientY); dragRef.current = next; setDrag(next);
    } else if (hasSceneTabDrag(event.dataTransfer)) {
      if (!onAttachScene) return;
      event.preventDefault(); event.stopPropagation(); event.dataTransfer.dropEffect = "move";
      setAttachBeforeKey(attachKeyAt(event.clientX, event.clientY));
      window.clearTimeout(attachTimerRef.current);
      attachTimerRef.current = window.setTimeout(() => setAttachBeforeKey(undefined), 160);
    } else fileDrop.onDragOver?.(event);
  };
  const onDrop = (event: DragEvent) => {
    if (dragRef.current) {
      event.preventDefault(); event.stopPropagation(); event.dataTransfer.dropEffect = "move";
      dragRef.current = locateDrop(dragRef.current, event.clientX, event.clientY);
      endDrag(true); releaseSuppression(); dragImageRef.current?.remove(); // 폴더 목록은 여기서 사라져 dragend가 전달되지 않을 수 있다.
    } else if (hasSceneTabDrag(event.dataTransfer)) {
      event.preventDefault(); event.stopPropagation(); setAttachBeforeKey(undefined);
      const context = readSceneTabDrag(event.dataTransfer), key = attachKeyAt(event.clientX, event.clientY);
      const beforeId = key === undefined ? undefined : beforeIdOf(key);
      if (context && key !== undefined) void onAttachScene?.(context, beforeId);
    } else fileDrop.onDrop?.(event);
  };
  useEffect(() => {
    if (!drag?.active) return;
    const cancel = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault(); event.stopPropagation(); endDrag(false);
    };
    document.addEventListener("keydown", cancel, true);
    return () => document.removeEventListener("keydown", cancel, true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [drag?.active]);

  const takeSuppressedClick = (): boolean => {
    if (!suppressClickRef.current) return false;
    suppressClickRef.current = false;
    return true;
  };

  const addFolder = () => {
    const folder = { id: newFolderId(), name: "새 폴더" };
    setEmptyFolders((previous) => [...previous, folder]);
    setEditingFolderId(folder.id); // 이름이 골라진 채 열린다 — Enter·바깥 = 저장, Esc = '새 폴더' 그대로
  };
  const renameFolder = (folder: TabFolder, name: string) => {
    setEmptyFolders((previous) => previous.map((item) => (item.id === folder.id ? { ...item, name } : item)));
    if (folderItem(folder.id)?.members.length) onTabFolder?.({ type: "rename", folderId: folder.id, name });
  };
  const ungroupFolder = (folder: TabFolder) => {
    setEmptyFolders((previous) => previous.filter((item) => item.id !== folder.id));
    if (folderItem(folder.id)?.members.length) onTabFolder?.({ type: "ungroup", folderId: folder.id });
  };
  const toggleFolder = (folderId: string, element: HTMLElement) => {
    if (openFolder?.id === folderId) {
      setOpenFolder(null);
      return;
    }
    const rect = element.getBoundingClientRect();
    setOpenFolder({ id: folderId, x: rect.left, y: rect.bottom + 4 });
  };

  // 삽입선 자리 — 줄 칸 열쇠 앞(null = 맨 뒤). 폴더에 넣는 중·놓을 곳 없음·제자리면 긋지 않는다.
  const dropLineKey = (() => {
    if (attachBeforeKey !== undefined) return attachBeforeKey;
    if (!drag?.active || drag.dropFolderId || drag.dropBeforeKey === undefined) return undefined;
    if (drag.dropBeforeKey === ownKey(drag) && !drag.fromList) return undefined;
    if (drag.folderId) {
      const target = items.find((item) => item.key === drag.dropBeforeKey);
      if (target?.kind === "tab" && target.inFolder?.id === drag.folderId) return undefined;
    }
    return drag.dropBeforeKey;
  })();
  // 폴더 목록의 삽입선 — 이 씬 줄 위(null = 맨 아래 줄 밑). 제자리(자기 위·자기 바로 아래)면 긋지 않는다.
  const listLine = (() => {
    if (!drag?.active || !drag.fromList || drag.listBeforeId === undefined || !openItem) return undefined;
    const ids = openItem.members.map((scene) => scene.id);
    const from = ids.indexOf(drag.sceneId ?? "");
    const to = drag.listBeforeId === null ? ids.length : ids.indexOf(drag.listBeforeId);
    return to === from || to === from + 1 ? undefined : drag.listBeforeId;
  })();

  const workspaceMarkOf = (scene: Scene) => {
    const assigned = normalizeSceneWorkspace(scene.workspace);
    if (!assigned) return null;
    const label = sceneWorkspaceLabel(scene, options ?? []);
    const missing = sceneWorkspaceMissing(scene, options);
    return <WorkspaceMark label={label || assigned.name || assigned.id} id={assigned.id} className={"sm" + (missing ? " missing" : "")} />;
  };

  // 보던 캔버스를 닫으면 줄에서 오른쪽(없으면 왼쪽) 탭으로, 남은 탭이 없으면 목록 화면으로
  const closeTab = (id: string) => {
    if (id === highlightedId) {
      const order: string[] = [];
      for (const item of items) for (const scene of item.kind === "tab" ? [item.scene] : item.members) {
        if (!order.includes(scene.id) && (scene.id === id || !detachedIds?.has(scene.id))) order.push(scene.id);
      }
      const at = order.indexOf(id);
      const next = order[at + 1] ?? order[at - 1];
      // 이동이 거절되면(Comfy 연결 실행 중 등) 닫지 않는다 — 판은 그대로인데 탭만 사라졌다(묶음 리뷰 4 D2)
      if ((next ? onSelect(next) : listView?.onChange(true)) === false) return;
    }
    setTabClosed(id, true);
  };

  const renderTab = (item: Extract<TabRowItem, { kind: "tab" }>) => {
    const { scene } = item;
    const away = !!detachedIds?.has(scene.id);
    const assigned = normalizeSceneWorkspace(scene.workspace);
    const label = sceneWorkspaceLabel(scene, options ?? []);
    const missing = sceneWorkspaceMissing(scene, options);
    const dimmed = sceneDimmed(scene, workspaceContext);
    const dragging = drag?.active && !drag.fromList && drag.sceneId === scene.id;
    // 어느 공간인지 **점이 아니라 표식으로** 보여 준다(Jay 2026-09-14) — 라임 점은 '지정됨' 만 말할 뿐 어느 공간인지는 못 알려 줬다.
    //  메뉴·툴바와 같은 표식이다.
    const mark = workspaceMarkOf(scene);
    const shortName = shortSceneName(scene.name);
    return (
      <span
        ref={setItemRef(item.key)}
        className={
          "scene-tab-wrap" +
          (highlightedId === scene.id ? " on" : "") +
          (dimmed ? " off-ws" : "") +
          (away ? " away" : "") +
          (dragging ? " dragging" : "")
        }
        data-scene-tab={scene.id}
      >
        {/* 고치는 동안은 단추가 아니다 — 끌기·클릭이 글칸 조작을 가로채지 않고, 단추 안에 입력칸을 두지 않는다 */}
        {editingId === scene.id && !away && !fixedScene ? (
          <span className="scene-tab editing">
            {mark}
            <SceneNameInput name={scene.name} onRename={(next) => onRename(scene.id, next)} onDone={() => setEditingId(null)} />
          </span>
        ) : (
        <button
          className="scene-tab"
          onMouseDown={(event) => { if (event.button === 1) event.preventDefault(); }} // 휠 클릭의 자동 스크롤 막기
          onDoubleClick={() => { if (!away && !fixedScene && !takeSuppressedClick()) setEditingId(scene.id); }}
          onAuxClick={(event) => {
            if (event.button !== 1) return;
            event.preventDefault();
            if (away) { onFocusScene?.(scene.id); return; }
            onWheelTab?.(scene.id);
          }}
          {...dragHandlers({ sceneId: scene.id })}
          onClick={() => {
            if (takeSuppressedClick()) return;
            if (away) { onFocusScene?.(scene.id); return; }
            onSelect(scene.id);
          }}
          onContextMenu={(event) => {
            event.preventDefault();
            if (away || fixedScene) return;
            setMenu({
              sceneId: scene.id,
              sceneName: scene.name,
              current: assigned,
              x: event.clientX,
              y: event.clientY,
            });
          }}
          // 탭은 이름을 12자에서 자르고 끝을 흐린다(data-cut·data-overflow, scene.css) — 전체 이름은 여기 첫 줄로 본다. 앱 설명 창은 위 NodeTip(Jay 2026-11-02).
          title={away ? `${scene.name}\n${t("다른 창에 열려 있습니다 — 누르면 그 창으로")}` : [scene.name, sceneTabTitle(scene, workspaceContext, label, missing)].filter(Boolean).join("\n")}
          data-tip-head={scene.name}
          data-tip-tone={missing ? "bad" : dimmed ? "warn" : undefined}
          data-tip-ws-id={assigned?.id}
          data-tip-ws-label={assigned ? label || assigned.name || assigned.id : undefined}
          data-tip-ws-missing={missing ? "" : undefined}
        >
          {away ? <WindowIcon /> : mark}
          <span className="scene-tab-name" data-cut={shortName !== scene.name || undefined}>{shortName}</span>
          {isOrphan(scenes, scene.id) && <small>{t("부모 없음")}</small>}
          {backupSkippedIds?.has(scene.id) ? <BackupSkippedBadge name={scene.name} /> : null}
        </button>
        )}
        {!fixedScene ? <button className="scene-del" title={away ? t("다른 창에서 작업 중입니다") : ctrlHeld ? "캔버스 삭제" : "캔버스 닫기 · Ctrl+클릭 = 삭제"} disabled={away}
          // 누름으로 초점을 받지 않는다 — 받으면 확인 창을 Esc 로 닫을 때 초점이 × 로 돌아와 키보드 초점 테두리가 남았다(Jay 12-02). Tab 으로는 그대로 간다
          onMouseDown={(event) => event.preventDefault()}
          onClick={(event) => {
            if (event.ctrlKey) setDeleteId(scene.id);
            else if (readCloseNoAsk()) closeTab(scene.id);
            else setCloseId(scene.id);
          }}>
          ×
        </button> : null}
      </span>
    );
  };

  // 폴더 칸 — 누름 = 안의 탭 목록, 더블클릭 = 이름, 우클릭 = 이름·풀기, 끌기 = 폴더째 옮기기. × 는 없다(탭 × 와 헷갈리지 않게).
  const renderFolder = (item: FolderItem) => {
    const { folder, members } = item;
    if (editingFolderId === folder.id && !members.some(scene => detachedIds?.has(scene.id))) {
      return (
        <span ref={setItemRef(item.key)} className="scene-tab-folder editing" data-tab-folder={folder.id}>
          <FolderIcon />
          <SceneNameInput name={folder.name} label="폴더 이름" onRename={(next) => renameFolder(folder, next)} onDone={() => setEditingFolderId(null)} />
        </span>
      );
    }
    const open = openFolder?.id === folder.id;
    return (
      <button
        ref={setItemRef(item.key)}
        type="button"
        className={
          "scene-tab-folder" +
          (open ? " open" : "") +
          (members.some((scene) => scene.id === activeId) ? " has-cur" : "") +
          (drag?.active && drag.dropFolderId === folder.id ? " drop" : "") +
          (drag?.active && drag.folderId === folder.id ? " dragging" : "")
        }
        data-tab-folder={folder.id}
        aria-haspopup="menu"
        aria-expanded={open}
        title={members.length ? `${folder.name} — 탭 ${members.length}개` : `${folder.name} — 비어 있음, 탭을 끌어 넣으세요`}
        {...dragHandlers({ folderId: folder.id })}
        onClick={(event) => {
          if (takeSuppressedClick()) return;
          toggleFolder(folder.id, event.currentTarget);
        }}
        onDoubleClick={() => {
          if (members.some(scene => detachedIds?.has(scene.id))) return;
          setOpenFolder(null);
          setEditingFolderId(folder.id);
        }}
        onContextMenu={(event) => {
          event.preventDefault();
          setOpenFolder(null);
          setFolderMenu({ folder, x: event.clientX, y: event.clientY });
        }}
      >
        <FolderIcon />
        <span className="scene-tab-folder-name">{folder.name}</span>
        {members.length ? <span className="scene-tab-folder-count">{members.length}</span> : null}
      </button>
    );
  };

  return (
    <div className={"scene-bar scene-tabstrip" + (strip.narrow ? " narrow" : "") + (fileOver ? " file-over" : "") + (listView?.on ? " listing" : "") + (ctrlHeld ? " ctrl-del" : "")} ref={barRef} onDragOver={onDragOver} onDrop={onDrop}
      onMouseDownCapture={event => {
        if ((event.target as Element).closest("[data-scene-retry]")) return;
        if (event.target instanceof HTMLImageElement) event.target.draggable = false;
        suppressClickRef.current = false; window.clearTimeout(suppressTimerRef.current);
        setRetry(null); attemptRef.current += 1;
      }}>
      <NodeTip
        rootRef={barRef}
        within=".scene-tab"
        className="tab"
        actions={(element, { close }) => {
          const sceneId = tipSceneId(element);
          if (!sceneId || !tabActions?.length || detachedIds?.has(sceneId)) return null;
          return (
            <SceneIoButtons
              blocked={scenes.some(scene => scene.id === sceneId && hasPageCards(scene)) ? PAGE_EXPORT_MESSAGE : undefined}
              actions={tabActions}
              run={(action) => {
                close();
                onTabAction?.(sceneId, action);
              }}
            />
          );
        }}
        head={(element, { close, pin }) => {
          const sceneId = tipSceneId(element);
          if (!sceneId || detachedIds?.has(sceneId) || fixedScene) return null;
          return <SceneTipName name={element.dataset.tipHead ?? ""} onRename={(next) => onRename(sceneId, next)} pin={pin} close={close} />;
        }}
      />
      {listView && <button type="button" className={"scene-list-btn" + (listView.on ? " on" : "")} aria-pressed={listView.on}
        aria-label={t("모든 캔버스 목록")} title={listView.on ? t("보던 캔버스로 돌아가기") : t("모든 캔버스 목록")}
        onClick={() => listView.onChange(!listView.on)}><GridIcon /></button>}
      {strip.left ? <button type="button" className="scene-tabnav" aria-label={t("이전")} title={t("이전")}
        onClick={() => strip.page(-1)}><ChevronIcon dir="left" /></button> : null}
      {/* 끄는 동안 줄이 돌면(휠) 잰 칸 자리를 버린다 — 옛 자리로 폴더 판정·놓기를 해 화면과 다른 곳에 놓였다(묶음 리뷰 4 C2) */}
      <div ref={scrollRef} className={"scene-tabscroll" + (strip.left ? " cut-l" : "") + (strip.right ? " cut-r" : "")} onScroll={() => { dragRectsRef.current = null; }}>
      {items.map((item, index) => {
        if (item.kind === "tab" && item.inFolder) return null; // 보는 탭이 폴더 안이면 아래에서 그 폴더 칸과 한 덩어리로 그린다
        const next = items[index + 1];
        const joined = item.kind === "folder" && next?.kind === "tab" && next.inFolder?.id === item.folder.id ? next : undefined;
        return (
          <Fragment key={item.key}>
            {/* 삽입선은 칸 바깥에 그린다 — .scene-tab-wrap 은 overflow:hidden 이라 안에 그리면 잘린다(코덱스 P2). */}
            {dropLineKey === item.key ? <span className="scene-drop-line" /> : null}
            {item.kind === "tab" ? (
              renderTab(item)
            ) : joined ? (
              // 소속 표시(Jay 2026-11-11 A안) — 폴더 칸과 그 탭이 붙어 한 알약. 지금 보는 탭이면 라임 테두리가 둘을 함께 두르고(cur),
              //  폴더에서 마지막으로 연 탭(다른 탭을 고른 뒤)이면 같은 알약에 회색
              <span className={"scene-tab-folder-join" + (joined.scene.id === activeId ? " cur" : "")}>
                {renderFolder(item)}
                {renderTab(joined)}
              </span>
            ) : (
              renderFolder(item)
            )}
          </Fragment>
        );
      })}
      {/* 맨 뒤에 놓을 때의 삽입선 */}
      {dropLineKey === null ? <span className="scene-drop-line" /> : null}
      </div>
      {/* 새 탭 자리는 도는 칸 밖 — 줄이 넘쳐도 늘 보이고, 아래로 내려오는 안내 알약이 칸에 잘리지 않는다 */}
      {fileOver ? (
        // 파일을 끄는 동안의 새 탭 자리 — 히스토리 탭은 맨 뒤에 생긴다
        <>
          <span className="scene-drop-line" />
          <span className="scene-tab-dropghost" aria-hidden="true">
            ＋ 히스토리
            <span className="scene-tab-dropghost-pill">새 탭에 히스토리로 열기</span>
          </span>
        </>
      ) : null}
      {strip.right ? <button type="button" className="scene-tabnav" aria-label={t("다음")} title={t("다음")}
        onClick={() => strip.page(1)}><ChevronIcon dir="right" /></button> : null}
      {!fixedScene ? <button
        className="scene-add"
        onClick={onAdd}
        onMouseEnter={onTabFolder ? (event) => {
          hoverAdd(true);
          const box = event.currentTarget.getBoundingClientRect();
          setAddMenu({ x: box.left, y: box.bottom + 4 });
        } : undefined}
        onMouseLeave={onTabFolder ? () => hoverAdd(false) : undefined}
        onContextMenu={
          onTabFolder
            ? (event) => {
                event.preventDefault();
                setAddMenu({ x: event.clientX, y: event.clientY });
              }
            : undefined
        }
        title={onTabFolder ? undefined : "씬 추가"} // 메뉴가 바로 뜨니 설명 상자는 메뉴에 겹치기만 한다
        aria-label="씬 추가"
      >
        {/* 글자 '+' 는 글꼴 기준선 때문에 아래로 치우친다(Jay 12-02) — SVG 로 가운데 */}
        <StepIcon plus size={12} stroke={3.5} />
      </button> : null}
      {retry && scenes.some(scene => scene.id === retry.sceneId) && !detachedIds?.has(retry.sceneId) ? (
        <span className="scene-window-retry" role="status">
          {t("창을 열지 못했습니다")}
          <button type="button" data-scene-retry onClick={() => void detach(retry.sceneId, retry.screenX, retry.screenY)}>{t("다시 열기")}</button>
        </span>
      ) : null}
      {saveFailing && onExportAll ? (
        // 알림 한 줄은 다른 알림에 덮인다 — 실패하는 동안 여기 계속 떠 있고, 누르면 그 자리에서 건진다.
        <button
          className="scene-restore scene-unsaved"
          onClick={onExportAll}
          title="캔버스를 이 PC 저장소에 쓰지 못하고 있습니다. 작업은 화면에 그대로 있고 계속 다시 시도합니다. 눌러서 지금 상태 전체를 파일로 내려받아 두세요."
        >
          ⚠ 저장 안 됨 — 눌러서 파일로 내려받기
        </button>
      ) : null}
      {backupOnly > 0 && onImportBackup ? (
        // 다른 브라우저(앱 전용 프로필)에서 만든 씬이 이 PC 의 DB 백업에 남아 있을 때만 뜬다.
        <button
          className="scene-restore"
          onClick={onImportBackup}
          title={`이 브라우저에 없는 씬 ${backupOnly}개가 이 PC 의 백업에 있습니다. 눌러서 가져옵니다(현재 씬은 그대로 둡니다).`}
        >
          ⤓ 백업에서 씬 {backupOnly}개 가져오기
        </button>
      ) : null}
      {addMenu ? (
        <FloatingMenu x={addMenu.x} y={addMenu.y} label="추가" onClose={() => setAddMenu(null)} onHover={hoverAdd}>
          <button type="button" role="menuitem" className="scene-tab-menu-item" onClick={() => { setAddMenu(null); onAdd(); }}>
            <CanvasIcon />
            씬 추가
          </button>
          <button type="button" role="menuitem" className="scene-tab-menu-item" onClick={() => { setAddMenu(null); addFolder(); }}>
            <FolderIcon />
            폴더 추가
          </button>
        </FloatingMenu>
      ) : null}
      {openFolder && openItem ? (
        <FloatingMenu
          key={openItem.folder.id}
          x={openFolder.x}
          y={openFolder.y}
          label={`${openItem.folder.name} 폴더`}
          ignore={`[data-tab-folder="${openItem.folder.id}"]`}
          onClose={() => { if (dragRef.current) endDrag(false); else setOpenFolder(null); }}
        >
          {openItem.members.length ? (
            openItem.members.map((scene, index) => (
              <button
                key={scene.id}
                ref={setRef(listRowRefs.current, scene.id)}
                type="button"
                role="menuitem"
                className={
                  "scene-tab-menu-item" +
                  (scene.id === activeId ? " cur" : "") +
                  (drag?.active && drag.fromList && drag.sceneId === scene.id ? " dragging" : "") +
                  (listLine === scene.id ? " drop-before" : "") +
                  (listLine === null && index === openItem.members.length - 1 ? " drop-after" : "")
                }
                title={scene.name}
                {...dragHandlers({ sceneId: scene.id, fromList: true })}
                onClick={() => {
                  if (takeSuppressedClick()) return;
                  if (detachedIds?.has(scene.id)) { onFocusScene?.(scene.id); return; }
                  setOpenFolder(null);
                  onSelect(scene.id);
                }}
              >
                {detachedIds?.has(scene.id) ? <WindowIcon /> : workspaceMarkOf(scene) ?? <CanvasIcon />}
                <span className="scene-tab-menu-name">{scene.name}</span>
              </button>
            ))
          ) : (
            <div className="scene-tab-menu-empty">비어 있음 — 탭을 끌어 넣으세요</div>
          )}
        </FloatingMenu>
      ) : null}
      {folderMenu ? (
        <FloatingMenu key={folderMenu.folder.id} x={folderMenu.x} y={folderMenu.y} label="폴더" onClose={() => setFolderMenu(null)}>
          {folderItem(folderMenu.folder.id)?.members.some(scene => detachedIds?.has(scene.id)) ? (
            <button type="button" role="menuitem" className="scene-tab-menu-item" disabled>{t("다른 창에서 작업 중입니다")}</button>
          ) : <SceneNameInput
            name={folderMenu.folder.name}
            label="폴더 이름"
            onRename={(next) => renameFolder(folderMenu.folder, next)}
            onDone={() => setFolderMenu(null)}
          />}
          <div className="scene-tab-menu-sep" />
          <button
            type="button"
            role="menuitem"
            className="scene-tab-menu-item"
            disabled={folderItem(folderMenu.folder.id)?.members.some(scene => detachedIds?.has(scene.id))}
            onClick={() => {
              setFolderMenu(null);
              ungroupFolder(folderMenu.folder);
            }}
          >
            폴더 풀기
            <span className="scene-tab-menu-key">탭은 줄로</span>
          </button>
        </FloatingMenu>
      ) : null}
      {menu && !detachedIds?.has(menu.sceneId) && !fixedScene ? (
        <SceneWorkspaceMenu
          // 다른 탭의 메뉴로 바뀌면 새로 만든다 — 메뉴는 바깥을 '눌러야' 닫히므로, 키보드(Shift+F10)로 다른 탭의 메뉴를 열면 떠 있는 채
          //  대상만 바뀐다. 그때 이름칸에 앞 탭의 이름이 남아 Enter 가 그 이름을 새 탭에 저장했다(조작 규칙 43).
          key={menu.sceneId}
          target={menu}
          onAssign={onAssignWorkspace}
          onRename={onRename}
          onClose={() => setMenu(null)}
        />
      ) : null}
      {deleting && !pageParentId(deleting) && hasChildren(scenes, deleting.id) ? <PageDeleteBlocked scenes={scenes} scene={deleting} onClose={() => setDeleteId(null)} onOpen={onSelect} /> : deleting && pageParentId(deleting) && !detachedIds?.has(deleting.id) && !fixedScene ? <PageTrashConfirm scenes={scenes} scene={deleting} onCancel={() => setDeleteId(null)} onConfirm={() => { setDeleteId(null); onDelete(deleting.id); }} /> : deleting && !detachedIds?.has(deleting.id) && !fixedScene ? (
        <SceneDeleteConfirm
          key={deleting.id} // 다른 탭의 × 로 바뀌면 새로 띄운다(초점도 다시 삭제 단추로)
          name={deleting.name}
          onConfirm={() => {
            setDeleteId(null);
            onDelete(deleting.id);
          }}
          onCancel={() => setDeleteId(null)}
        />
      ) : null}
      {closing && !detachedIds?.has(closing.id) && !fixedScene ? (
        <SceneCloseConfirm
          key={closing.id}
          name={closing.name}
          onConfirm={(noAsk) => {
            if (noAsk) writeStored(STORAGE_KEYS.tabCloseNoAsk, "1");
            setCloseId(null);
            closeTab(closing.id);
          }}
          onCancel={() => setCloseId(null)}
        />
      ) : null}
    </div>
  );
}
