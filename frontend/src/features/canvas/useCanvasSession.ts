import { normalizeTableCard } from "../../lib/sceneTable";
import { pruneComfyGroupPlan, comfyNodeBindings } from "../../lib/comfyWorkflow";
import { comfyRoleBindings, comfyInputNodesError, comfyInputNodeKey, comfyInputNodeName, comfyInputNodeNamed, comfyInputNameHasInvalidChars, comfyDisplayInputNodes, comfyContentKey, comfySavedLayout, stripComfyEnvelope } from "../../lib/comfyWorkflow";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, type MutableRefObject } from "react";
import { getAccountNamespace } from "../../lib/accountScope";
import { SCENE_IMPORT_MAX_BYTES, uid, settleComfyRunning, sceneSnapshotSource, type Scene, type SceneRef } from "../../lib/scenes";
import { canvasSceneTarget, onCanvasMemoryReturn, ownsScene } from "../../lib/popupWindows";
import { comfyRunningIn } from "../../lib/sceneComfyRunningStore";
import { freezeLegacyCollectorOrder, comfyLegacyRoleConfig, comfyMultimodalCandidates, comfyMinCardHeight, comfyTextKeys, comfyTextDriveKeys, resolveEdgeRole } from "../../lib/sceneEdges";
import { upgradeComfyInputBindings, upgradeComfyInputNodes } from "../../lib/sceneComfyInputs";
import { comfyCutKeys, comfyCutStatus, comfyCuttableKeys, comfyCutGraph, comfyInactiveSources, parseComfyWorkflow, cleanComfyInputRoles, comfyEditableValue, comfyMediaInput, comfyOptionType } from "../../lib/comfyWorkflow";
import { appendSceneReferenceCards, pasteSceneClipboard, type SceneClipboard } from "../../lib/sceneInteractions";
import { useSceneHistory } from "../../lib/useSceneHistory";
import { useSceneInputCommit } from "../../lib/useSceneInputCommit";
import type { SceneLayerMove } from "../../lib/useSceneCardMove";
import type { Generation } from "../../types";
import { createCanvasDocumentPort, type CanvasWriteReceipt } from "./session";
import { applyCanvasEdit, type CanvasEditCommand, type CanvasSnapshot } from "./edits";
import { withCanvasReferences } from "./references";
import { relinkCards, type RelinkTarget } from "./assetRefs";
import { applyCanvasComfyCommand, isCanvasComfyCommand, type CanvasComfyCommand } from "./comfyCommands";
import { CARD_W, CARD_H, collapsedMemberIds, liveSceneGroups } from "../../lib/sceneDerive";
import type { SceneCard } from "../../lib/scenes";
import type { SceneSnap } from "../../lib/sceneUndoStore";
import { createCanvasGestures, type CanvasGestureActive } from "./gestures";

import { createMovePreview } from "./movePreview";
import { activeNativeDropTrace, traceNativeDropSegment, withNativeDropTrace, type NativeDropTrace } from "../../lib/assetsApi";

let lastOpenEpoch = 0;

export type CanvasInputCommand = CanvasEditCommand | CanvasComfyCommand;
interface CanvasDropReceipt { acceptedCards: SceneCard[] }

// 기존 history/input 엔진은 이 세션의 내부다. 화면의 좌표/선택/패널 상태는 Board에 남긴다.
// GPU 보기 모드에서도 받는 명령 — 실행 결과 반영(승인된 비동기)·파생뿐(features/canvas/gpu, 계약 readonly 허용 목록)
const VIEW_MODE_ALLOWED: ReadonlySet<string> = new Set(["refreshComfyMetadata", "showComfyRunning", "updateComfyRuntime", "saveComfyOutputs", "synchronizeReferences"]);

export function useCanvasSession(options: Omit<Parameters<typeof useSceneHistory>[0], "onChange"> & {
  onChange: (snapshot: SceneSnap) => CanvasWriteReceipt | void;
  layerMoveRef: MutableRefObject<SceneLayerMove | null>;
  generationDataRef?: { readonly current: Readonly<Record<string, Generation>> };
  cardSize?: (card: SceneCard) => { w: number; h: number };
  sourceScene?: Scene;
  onReceiveScene?: (sceneId: string, switched: boolean, replaced: boolean) => void;
  /** GPU 보기 모드의 사용자 편집 허용(isFrozen 과 따로) — 거짓이면 사용자 변경 입구(편집 명령·레퍼런스 넣기·붙여넣기·되돌리기·다시하기·제스처
   *  시작)를 거절한다. 씬 수신·실패 정리·Comfy 결과(승인된 비동기 결과)·참조 동기화(파생)는 막지 않는다. 없으면 늘 허용. */
  editAllowed?: () => boolean;
  onEditRefused?: () => void;
  onComfyLayoutError?: (message: string) => void;
  onTableError?: (message: string) => void;
  beforeFlush?: () => void; // 화면의 임시 입력도 씬 전환·창 인계·닫기 전에 문서 명령으로 확정한다.
}) {
  const account = getAccountNamespace();
  const ownSnapshots = useMemo(() => new WeakSet<object>(), [account, options.sceneId]);
  // 발신 객체를 기억하되 history에는 이 편집의 영수증을 그대로 돌려준다.
  const history = useSceneHistory({ ...options, onChange: snapshot => {
    if (activeNativeDropTrace) {
      const trace = activeNativeDropTrace;
      traceNativeDropSegment(trace, "sync_store_begin");
      try { ownSnapshots.add(snapshot); return options.onChange(snapshot); }
      finally { traceNativeDropSegment(trace, "sync_store_end"); }
    }
    ownSnapshots.add(snapshot);
    return options.onChange(snapshot);
  } });
  const input = useSceneInputCommit({ ...options, switchingRef: options.frozenRef,
    persist: history.persist, hasUncommittedSnapshot: history.hasUncommittedSnapshot, canPersist: () => current() });
  const sourceSceneRef = useRef(options.sourceScene); sourceSceneRef.current = options.sourceScene;
  const target = useMemo(() => Object.freeze({ accountNamespace: account, sceneId: options.sceneId, openEpoch: ++lastOpenEpoch }), [account, options.sceneId]);
  const movePreview = useMemo(createMovePreview, [target]);
  useLayoutEffect(() => () => movePreview.clear(), [movePreview]);
  const live = useRef(target); live.current = target;
  const mounted = useRef(true);
  const gestureActiveRef = useRef<CanvasGestureActive | null>(null);
  const initialMemoRef = useRef<string | null>(null);
  const strokeStyleRef = useRef<string | null>(null);
  const tableCellRef = useRef<string | null>(null);
  const tableBytesRef = useRef<{ source: Scene | undefined; snapshot: CanvasSnapshot; bytes: number; canonicalCard?: SceneCard } | null>(null);
  const current = () => mounted.current && live.current === target && target.accountNamespace === getAccountNamespace()
    && ownsScene(canvasSceneTarget(target.sceneId)) && options.sceneIdRef.current === target.sceneId && !options.frozenRef.current;
  const snapshot = (): CanvasSnapshot => ({ cards: options.cardsRef.current, edges: options.edgesRef.current, groups: options.groupsRef.current });
  const tableFits = (next: CanvasSnapshot, command?: Extract<CanvasEditCommand, { type: "editTable" | "styleStroke" }>) => {
    const source = sourceSceneRef.current, before = snapshot(), cached = tableBytesRef.current;
    const same = cached && cached.source === source && cached.snapshot.cards === before.cards
      && cached.snapshot.edges === before.edges && cached.snapshot.groups === before.groups;
    const encoder = new TextEncoder();
    const sceneBytes = (value: CanvasSnapshot) => encoder.encode(JSON.stringify({ ...(source ?? { id: options.sceneId, name: "", created_at: 0 }), ...value })).byteLength;
    const text = command?.type === "editTable" && command.action.type === "text" ? command.action : null;
    const colorOnly = command?.type === "styleStroke" && Object.keys(command.style).length === 1 && "color" in command.style;
    const previousCard = text || colorOnly ? before.cards.find(card => card.id === command!.cardId) : undefined;
    const nextCard = text || colorOnly ? next.cards.find(card => card.id === command!.cardId) : undefined;
    let bytes: number;
    // 앞 명령이 정리한 같은 카드면 칸 글·선 색만 달라져 씬 전체를 다시 읽지 않아도 된다.
    if (same && previousCard === cached.canonicalCard && nextCard && (text || colorOnly) && next.edges === before.edges && next.groups === before.groups) {
      const fieldBytes = (card: SceneCard) => encoder.encode(JSON.stringify(text ? card.table!.cells[text.row][text.col] : card.color)).byteLength;
      bytes = cached.bytes + fieldBytes(nextCard) - fieldBytes(previousCard!);
    } else bytes = sceneBytes(next);
    if (bytes > SCENE_IMPORT_MAX_BYTES && bytes >= (same ? cached.bytes : sceneBytes(before))) {
      options.onTableError?.("캔버스 저장 한도(5MB)를 넘어서 표를 바꿀 수 없습니다. 내용을 줄여 주세요");
      return false;
    }
    tableBytesRef.current = { source, snapshot: next, bytes, canonicalCard: nextCard };
    return true;
  };
  const generations = () => options.generationDataRef?.current || {};
  const editOk = () => !options.editAllowed || options.editAllowed();
  /** 사용자 변경 입구 — 보기 모드면 안내 한 번 하고 거짓(실행하지 않는다) */
  const userGate = () => {
    if (editOk()) return true;
    options.onEditRefused?.();
    return false;
  };
  const finishMemo = () => {
    if (!initialMemoRef.current && !tableCellRef.current && !strokeStyleRef.current) return;
    input.flushPending();
    initialMemoRef.current = null;
    tableCellRef.current = null;
    strokeStyleRef.current = null;
    history.endGesture();
  };
  // 제스처는 보기 모드에서 시작하지 않는다(시작 손잡이가 빈 손잡이를 돌려준다 — current 가 거짓일 때와 같다)
  const gestures = createCanvasGestures({ cardsRef: options.cardsRef, edgesRef: options.edgesRef, groupsRef: options.groupsRef,
    setCards: options.setCards, setGroups: options.setGroups, history, current: () => { const allowed = current() && editOk(); if (allowed) finishMemo(); return allowed; },
    withGenerationRefs: (cards, edges) => withCanvasReferences(cards, edges, generations()),
    cardSize: options.cardSize || (card => ({ w: card.w ?? CARD_W, h: card.h ?? CARD_H })), activeRef: gestureActiveRef });
  const reflect = (next: CanvasSnapshot) => {
    if (next.edges !== options.edgesRef.current) { options.edgesRef.current = next.edges; options.setEdges(next.edges); }
    if (next.groups !== options.groupsRef.current) { options.groupsRef.current = next.groups; options.setGroups(next.groups); }
  };
  const synchronizeReferences = () => {
    const edit = applyCanvasEdit(snapshot(), { type: "synchronizeReferences" }, generations());
    if (edit) input.applyCards(edit.snapshot.cards, "persistDerived");
  };
  const execute = useCallback((command: CanvasInputCommand): boolean | CanvasDropReceipt => {
    if (!current()) return false;
    // 실행 결과 반영(승인된 비동기 — Comfy 진행·결과·메타 갱신)·참조 동기화(파생)는 보기 모드에서도 받는다. 그 밖은 사용자 변경이다 —
    //  Comfy 라도 설정 바꾸기·워크플로 교체·결과 되찾기(recoverCardGeneration)는 사용자가 누른 것이라 거절한다(11-11 리뷰: 되찾기 창이 보기 모드에 남았다).
    if (!VIEW_MODE_ALLOWED.has(command.type) && !userGate()) return false;
    if (initialMemoRef.current && !(command.type === "editNodeText" && command.cardId === initialMemoRef.current) && !VIEW_MODE_ALLOWED.has(command.type)) finishMemo();
    const cellKey = command.type === "editTable" && command.action.type === "text" ? `${command.cardId}:${command.action.row}:${command.action.col}` : null;
    if (tableCellRef.current && tableCellRef.current !== cellKey && !VIEW_MODE_ALLOWED.has(command.type)) finishMemo();
    if (strokeStyleRef.current && !(command.type === "styleStroke" && command.cardId === strokeStyleRef.current) && !VIEW_MODE_ALLOWED.has(command.type)) finishMemo();
    if (command.type === "createMemo") {
      input.flushPending();
      history.beginGesture();
      initialMemoRef.current = command.id;
    }
    if (isCanvasComfyCommand(command)) {
      try {
        if (command.type === "importComfyWorkflow" || command.type === "replaceComfyWorkflow") stripComfyEnvelope(command.workflow.content);
        if (command.type === "setComfyInputRole") stripComfyEnvelope(command.expectedContent);
        if (command.type === "saveComfyConfig") stripComfyEnvelope(command.cfg.content
          ?? options.cardsRef.current.find(card => card.id === command.cardId)?.comfyCfg?.content ?? "");
      } catch {
        options.onComfyLayoutError?.("파일을 읽지 못했습니다 — 올바른 ComfyUI 파일인지 확인하세요"); return false;
      }
      if (command.type === "importComfyWorkflow") {
        const card = options.cardsRef.current.find(item => item.id === command.cardId && item.kind === "comfy");
        if (!card || comfyInputNodesError(command.imported)) return false;
        input.flushPending();
        const edges = options.edgesRef.current.filter(edge => edge.to !== card.id
          || options.cardsRef.current.find(item => item.id === edge.from)?.kind === "set");
        const workflow = { ...command.workflow, content: stripComfyEnvelope(command.workflow.content) };
        const imported = { ...command.imported, content: workflow.content,
          ...(command.imported.insideLayout ? { insideLayout: { ...command.imported.insideLayout, contentKey: comfyContentKey(workflow.content) } } : {}) };
        const candidate = options.cardsRef.current.map(item => item === card ? { ...item, comfyCfg: { ...item.comfyCfg, ...imported, ...workflow } } : item);
        if (new TextEncoder().encode(JSON.stringify({ ...sourceSceneRef.current, ...snapshot(), cards: candidate, edges })).byteLength > SCENE_IMPORT_MAX_BYTES) {
          options.onComfyLayoutError?.("씬이 5MiB를 넘어 파일을 넣지 못했습니다"); return false;
        }
        let applied = false;
        applyCanvasComfyCommand({ ...command, workflow, type: "replaceComfyWorkflow" }, {
          sceneId: options.sceneId, cardsRef: options.cardsRef, history,
          input: { applyCards: (cards, mode, meta) => {
            const next = cards.map(item => {
              if (item.id !== card.id) return item;
              const cfg = { ...item.comfyCfg, ...imported, ...workflow, cutLinks: undefined,
                insideLayout: imported.insideLayout, comfyPublic: imported.comfyPublic };
              return { ...item, comfyCfg: cfg, h: Math.max(item.h ?? CARD_H, comfyMinCardHeight(cfg)) };
            });
            reflect({ ...snapshot(), edges }); input.applyCards(next, mode, meta); applied = true;
          } },
        });
        return applied;
      }
      if (command.type === "renameComfyInputNode") {
        if (typeof command.label === "string" && comfyInputNameHasInvalidChars(command.label)) {
          options.onComfyLayoutError?.("이름에 쓸 수 없는 글자가 있습니다"); return false;
        }
        input.flushPending();
        const card = options.cardsRef.current.find(item => item.id === command.cardId && item.kind === "comfy");
        const cfg = card?.comfyCfg;
        if (!cfg || cfg.content !== command.expectedContent || typeof command.label !== "string") return false;
        let label = command.label.trim();
        if ([...label].length > 20) { options.onComfyLayoutError?.("이름은 20자까지 쓸 수 있습니다"); return false; }
        const nodes = comfyDisplayInputNodes(comfyLegacyRoleConfig(cfg));
        const node = nodes.find(node => node.id === command.nodeId);
        if (!node) { if (!comfyNodeBindings(cfg)) options.onComfyLayoutError?.("현재 노드 정보가 필요합니다"); return false; }
        const index = nodes.filter(item => item.kind === node.kind).findIndex(item => item.id === node.id);
        if (label && label === comfyInputNodeName(node, index)) return false;
        if (label === comfyInputNodeName({ kind: node.kind }, index)) {
          if (!comfyInputNodeNamed(node)) return false;
          label = "";
        }
        if (!label && !Object.prototype.hasOwnProperty.call(node, "label")) return false;
        try {
          const upgraded = upgradeComfyInputNodes(card!.id, options.cardsRef.current, options.edgesRef.current, generations());
          const id = upgraded.nodeIds.get(node.id) ?? node.id;
          const nextCfg = { ...upgraded.cfg, inputNodes: upgraded.cfg.inputNodes!.map(item => {
            if (item.id !== id) return item;
            const renamed = { ...item }; if (label) renamed.label = label; else delete renamed.label;
            return renamed;
          }) };
          const cards = options.cardsRef.current.map(item => item === card ? { ...item, comfyCfg: nextCfg } : item);
          if (new TextEncoder().encode(JSON.stringify({ ...sourceSceneRef.current, ...snapshot(), cards, edges: upgraded.edges })).byteLength > SCENE_IMPORT_MAX_BYTES)
            throw new Error("씬이 5MiB를 넘어 이름을 저장하지 못했습니다");
          reflect({ ...snapshot(), edges: upgraded.edges }); input.applyCards(cards, "persistUser");
          return true;
        } catch (error) { options.onComfyLayoutError?.(error instanceof Error ? error.message : "이름을 바꾸지 못했습니다"); return false; }
      }
      if (command.type === "moveComfyInsideNodes" && command.inputPositions) {
        input.flushPending();
        const card = options.cardsRef.current.find(item => item.id === command.cardId && item.kind === "comfy");
        if (!card?.comfyCfg || card.comfyCfg.content !== command.expectedContent) return false;
        try {
          const upgraded = upgradeComfyInputNodes(card.id, options.cardsRef.current, options.edgesRef.current, generations());
          const positions = Object.fromEntries(Object.entries(command.inputPositions).map(([id, point]) => [upgraded.nodeIds.get(id) ?? id, point]));
          let applied = false;
          const cards = options.cardsRef.current.map(item => item === card ? { ...item, comfyCfg: upgraded.cfg } : item);
          applyCanvasComfyCommand({ ...command, inputPositions: positions }, { sceneId: options.sceneId, cardsRef: { current: cards }, history,
            scene: { ...(sourceSceneRef.current ?? { id: options.sceneId, name: "", created_at: 0 }), ...snapshot(), cards, edges: upgraded.edges }, onLayoutError: options.onComfyLayoutError,
            input: { applyCards: (next, mode) => { reflect({ ...snapshot(), edges: upgraded.edges }); input.applyCards(next, mode); applied = true; } } });
          return applied;
        } catch (error) { options.onComfyLayoutError?.(error instanceof Error ? error.message : "입력을 바꾸지 못했습니다"); return false; }
      }
      if (command.type === "restoreComfyLinks" || command.type === "cutComfyLinks" || command.type === "placeComfyInputNode" || command.type === "deleteComfyInputNodes") {
        input.flushPending();
        const card = options.cardsRef.current.find(item => item.id === command.cardId && item.kind === "comfy");
        if (!card?.comfyCfg || card.comfyCfg.content !== command.expectedContent) return false;
        const cfg = card.comfyCfg;
        try {
          if (command.type === "restoreComfyLinks") {
            if (cfg.cutLinks === undefined) return false;
            const restored = { ...cfg };
            delete restored.cutLinks;
            input.applyCards(options.cardsRef.current.map(item => item === card ? { ...item, comfyCfg: restored,
              h: Math.max(card.h ?? CARD_H, comfyMinCardHeight(restored)) } : item), "persistUser");
            return true;
          }
          if (command.type === "cutComfyLinks") {
            const error = comfyCutStatus(cfg).error;
            if (error) throw new Error(error);
          }
          // 옛 명령의 자리만 지우기는 입력 역할 편집이 아니다. 새 Delete는 nodeIds를 전달한다.
          if (command.type === "placeComfyInputNode" && !command.position && !comfyNodeBindings(cfg)) {
            const role = command.kind === "ref" ? "multimodal" : "prompt";
            const hasRole = cfg.inputBindingVersion === 2 ? Object.values(cfg.inputRoles ?? {}).includes(role)
              : (cfg.paramExposed ?? []).some(key => command.kind === "text" ? comfyTextKeys(cfg).has(key) : comfyMultimodalCandidates(cfg).some(slot => slot.key === key));
            if (!hasRole) {
              const layout = comfySavedLayout(cfg.insideLayout, comfyContentKey(cfg.content || ""));
              if (!layout?.inputs?.[command.kind]) return false;
              const inputs = { ...layout.inputs }; delete inputs[command.kind];
              input.applyCards(options.cardsRef.current.map(item => item === card ? { ...item, comfyCfg: { ...cfg, insideLayout: { ...layout, inputs } } } : item), "persistUser");
              return true;
            }
          }
          const nodeEdit = command.type === "placeComfyInputNode" || command.type === "deleteComfyInputNodes"
            || (command.type === "cutComfyLinks" && (!!command.roleKeys?.length || comfyNodeBindings(cfg)));
          if (nodeEdit) {
            const upgraded = upgradeComfyInputNodes(card.id, options.cardsRef.current, options.edgesRef.current, generations());
            const nextCfg = { ...upgraded.cfg, inputNodes: upgraded.cfg.inputNodes!.map(node => ({ ...node })), inputNodeOf: { ...upgraded.cfg.inputNodeOf }, inputRoles: { ...upgraded.cfg.inputRoles } };
            let links = upgraded.edges;
            const removeKeys = (keys: string[]) => { for (const key of keys) { delete nextCfg.inputRoles[key]; delete nextCfg.inputNodeOf[key]; } };
            if (command.type === "placeComfyInputNode" && command.position) {
              if (!Number.isFinite(command.position.x) || !Number.isFinite(command.position.y)) return false;
              if (nextCfg.inputNodes.filter(node => node.kind === command.kind).length >= 32) throw new Error("같은 종류 입력 노드는 32개까지 둘 수 있습니다");
              nextCfg.inputNodes.push({ id: uid().replace(/[^A-Za-z0-9_-]/g, "").slice(0, 32), kind: command.kind, ...command.position });
            } else if (command.type === "deleteComfyInputNodes" || command.type === "placeComfyInputNode") {
              const ids = new Set(command.type === "placeComfyInputNode" ? nextCfg.inputNodes.filter(node => node.kind === command.kind).slice(0, 1).map(node => node.id)
                : command.nodeIds?.map(id => upgraded.nodeIds.get(id) ?? id) ?? nextCfg.inputNodes.filter(node => command.kinds.includes(node.kind)).map(node => node.id));
              if ([...ids].some(id => !nextCfg.inputNodes.some(node => node.id === id))) return false;
              const ports = new Set(nextCfg.inputNodes.filter(node => ids.has(node.id)).map(comfyInputNodeKey));
              nextCfg.inputNodes = nextCfg.inputNodes.filter(node => !ids.has(node.id));
              removeKeys(Object.keys(nextCfg.inputRoles).filter(key => ids.has(nextCfg.inputNodeOf[key])));
              for (const [key, id] of Object.entries(nextCfg.inputNodeOf)) if (ids.has(id)) delete nextCfg.inputNodeOf[key];
              links = links.filter(edge => edge.to !== card.id || !ports.has(edge.comfyInput || ""));
            } else if (command.type === "cutComfyLinks") {
              if (command.keys.some(key => !comfyCuttableKeys(cfg).has(key))) return false;
              if (command.roleKeys?.some(key => !nextCfg.inputRoles[key])) return false;
              if (command.keys.length) nextCfg.cutLinks = [...new Set([...comfyCutKeys(cfg.cutLinks), ...command.keys])].sort();
              const original = parseComfyWorkflow(cfg.content || ""), before = comfyInactiveSources(original, comfyCutGraph(cfg)), after = comfyInactiveSources(original, comfyCutGraph(nextCfg));
              removeKeys([...(command.roleKeys ?? []), ...Object.keys(nextCfg.inputRoles).filter(key => after.has(key.split("|")[0]) && !before.has(key.split("|")[0]))]);
            }
            pruneComfyGroupPlan(nextCfg);
            const error = comfyInputNodesError(nextCfg); if (error) throw new Error(error);
            if (JSON.stringify(nextCfg) === JSON.stringify(cfg)) return false;
            const cards = options.cardsRef.current.map(item => item === card ? { ...item, comfyCfg: nextCfg, h: Math.max(card.h ?? CARD_H, comfyMinCardHeight(nextCfg)) } : item);
            if (new TextEncoder().encode(JSON.stringify({ ...sourceSceneRef.current, ...snapshot(), cards, edges: links })).byteLength > SCENE_IMPORT_MAX_BYTES) throw new Error("씬이 5MiB를 넘어 입력 편집을 저장하지 못했습니다");
            const removedEdges = upgraded.edges.length - links.length;
            reflect({ ...snapshot(), edges: links }); input.applyCards(cards, "persistUser");
            if (removedEdges) options.onComfyLayoutError?.(`밖 선 ${removedEdges}개도 지웠습니다 · Ctrl+Z`);
            return true;
          }
          // 역할선 없는 Y는 기존 v2 끊김 편집이며 형식은 그대로 둔다.
          if (command.type !== "cutComfyLinks" || !command.keys.length) return false;
          const upgraded = upgradeComfyInputBindings(card.id, options.cardsRef.current, options.edgesRef.current, generations());
          if (command.keys.some(key => !comfyCuttableKeys(cfg).has(key))) return false;
          const nextCfg = { ...upgraded.cfg, cutLinks: [...new Set([...comfyCutKeys(cfg.cutLinks), ...command.keys])].sort() };
          const original = parseComfyWorkflow(cfg.content || ""), before = comfyInactiveSources(original, comfyCutGraph(cfg)), after = comfyInactiveSources(original, comfyCutGraph(nextCfg));
          nextCfg.inputRoles = Object.fromEntries(Object.entries(nextCfg.inputRoles ?? {}).filter(([key]) => !after.has(key.split("|")[0]) || before.has(key.split("|")[0])));
          const cards = options.cardsRef.current.map(item => item === card ? { ...item, comfyCfg: nextCfg, h: Math.max(card.h ?? CARD_H, comfyMinCardHeight(nextCfg)) } : item);
          if (new TextEncoder().encode(JSON.stringify({ ...sourceSceneRef.current, ...snapshot(), cards, edges: upgraded.edges })).byteLength > SCENE_IMPORT_MAX_BYTES) throw new Error("씬이 5MiB를 넘어 입력 편집을 저장하지 못했습니다");
          reflect({ ...snapshot(), edges: upgraded.edges }); input.applyCards(cards, "persistUser");
          return true;
        } catch (error) {
          options.onComfyLayoutError?.(error instanceof Error ? error.message : "입력을 바꾸지 못했습니다");
          return false;
        }
      }
      if (command.type === "setComfyInputRole") {
        const edit = command;
        input.flushPending();
        const card = options.cardsRef.current.find(item => item.id === edit.cardId && item.kind === "comfy");
        if (!card?.comfyCfg || card.comfyCfg.content !== edit.expectedContent) return false;
        const cfg = card.comfyCfg;
        const bindingError = comfyInputNodesError(cfg);
        if (bindingError) { options.onComfyLayoutError?.(bindingError); return false; }
        const [id, field] = edit.key.split("|");
        const node = comfyCutGraph(cfg).nodes.find(item => item.id === id);
        const value = node?.inputs.find(item => item.field === field);
        const media = !!node && comfyMediaInput(node, field);
        const param = edit.param?.key === edit.key ? edit.param : cfg.params?.find(item => item.key === edit.key);
        // Option 해제는 메타 없이 가능하지만 Ref/Text 해제도 v3 전환에 현재 노드 정보가 필요하다.
        if (edit.role === "multimodal") {
          if (!comfyMultimodalCandidates(cfg).some(slot => slot.key === edit.key)) return false;
        } else if (edit.role && (!value || value.link || (!comfyEditableValue(value.value) && !value.definition?.widget && value.definition?.type !== "STRING")
          || media || value.definition?.upload || !param || (edit.role === "option" && !comfyOptionType(param.inputType))
          || (edit.role === "prompt" && (param.type !== "text" || param.inputType !== "STRING" || (value.definition && value.definition.type !== "STRING") || param.choices?.length)))) return false;
        if ((cfg.inputBindingVersion === undefined || cfg.inputBindingVersion === 1) && cfg.inputRoles === undefined
          && (edit.role === "option" || (edit.role === undefined && !media && cfg.paramExposed?.includes(edit.key) && (edit.optionOnly || !comfyTextKeys(cfg).has(edit.key))))) {
          const exposed = (cfg.paramExposed || []).filter(key => key !== edit.key);
          if (edit.role === "option") exposed.push(edit.key);
          const params = (cfg.params || []).filter(item => item.key !== edit.key);
          if (param && edit.role === "option") params.push(param);
          if (JSON.stringify(exposed) === JSON.stringify(cfg.paramExposed || []) && JSON.stringify(params) === JSON.stringify(cfg.params || [])) return false;
          if (comfyTextKeys(cfg).has(edit.key) && !comfyTextDriveKeys(params, cfg.content).has(edit.key)) {
            const cards = new Map(options.cardsRef.current.map(item => [item.id, item]));
            const edges = options.edgesRef.current;
            const lastText = !comfyTextDriveKeys(params, cfg.content).size;
            reflect({ ...snapshot(), edges: edges.filter(edge => edge.to !== card.id || resolveEdgeRole(edge, cards, {}, edges) !== "text"
              || (!lastText && edge.comfyInput !== edit.key)) });
          }
          return applyCanvasComfyCommand({ type: "saveComfyConfig", cardId: card.id, cfg: { paramExposed: exposed, params }, inputEdit: true },
            { sceneId: options.sceneId, cardsRef: options.cardsRef, input, history });
        }
        try {
          const optionEdit = edit.role === "option" || edit.optionOnly || (edit.role === undefined && comfyRoleBindings(cfg) && !cleanComfyInputRoles(cfg.inputRoles)[edit.key]);
          const upgraded = optionEdit ? { cfg, edges: options.edgesRef.current, nodeIds: new Map<string, string>() }
            : upgradeComfyInputNodes(card.id, options.cardsRef.current, options.edgesRef.current, generations());
          const damaged = comfyInputNodesError(upgraded.cfg); if (damaged) throw new Error(damaged);
          const roles = { ...cleanComfyInputRoles(upgraded.cfg.inputRoles) };
          const oldRole = roles[edit.key];
          const inputNodeOf = { ...upgraded.cfg.inputNodeOf }, inputNodes = upgraded.cfg.inputNodes?.map(node => ({ ...node }));
          const oldOwner = inputNodeOf[edit.key];
          delete inputNodeOf[edit.key];
          if (comfyNodeBindings(upgraded.cfg) && (edit.role === "multimodal" || edit.role === "prompt")) {
            const kind = edit.role === "multimodal" ? "ref" : "text";
            let node = edit.inputNodeId ? inputNodes!.find(node => node.id === (upgraded.nodeIds.get(edit.inputNodeId!) ?? edit.inputNodeId) && node.kind === kind) : inputNodes!.find(node => node.kind === kind);
            if (edit.inputNodeId && !node) return false;
            if (!node) { node = { id: uid().replace(/[^A-Za-z0-9_-]/g, "").slice(0, 32), kind, x: -300, y: kind === "ref" ? 0 : 150 }; inputNodes!.push(node); }
            inputNodeOf[edit.key] = node.id;
          }
          const exposed = (upgraded.cfg.paramExposed || []).filter(key => key !== edit.key);
          delete roles[edit.key];
          if (edit.role === "option") exposed.push(edit.key);
          else if (edit.role) roles[edit.key] = edit.role;
          const params = (upgraded.cfg.params || []).filter(item => item.key !== edit.key);
          if (param && (edit.role === "option" || edit.role === "prompt")) params.push(param);
          const workflow = parseComfyWorkflow(cfg.content || "");
          const paramValues = Object.fromEntries(Object.entries(upgraded.cfg.paramValues ?? {}).filter(([key, value]) => {
            const [id, field] = key.split("|"), node = workflow.nodes.find(node => node.id === id);
            return comfyEditableValue(value) && !(node && comfyMediaInput(node, field));
          }));
          if (edit.role === "option" && paramValues[edit.key] === undefined && comfyEditableValue(value?.value)) paramValues[edit.key] = value.value;
          const nextCfg = { ...upgraded.cfg, inputRoles: roles, paramExposed: exposed, params, paramValues,
            ...(comfyNodeBindings(upgraded.cfg) ? { inputNodes, inputNodeOf } : {}) };
          pruneComfyGroupPlan(nextCfg);
          const nodeError = comfyInputNodesError(nextCfg); if (nodeError) throw new Error(nodeError);
          if (JSON.stringify(nextCfg) === JSON.stringify(cfg)) return false;
          const lastMedia = oldRole === "multimodal" && !Object.values(roles).includes("multimodal");
          const oldNode = upgraded.cfg.inputNodes?.find(node => node.id === oldOwner);
          const dropOldNode = oldNode && edit.role !== oldRole && !Object.entries(roles).some(([key, role]) => inputNodeOf[key] === oldOwner && role === oldRole);
          const links = upgraded.edges.filter(edge => edge.to !== card.id
            || (comfyNodeBindings(upgraded.cfg) ? !(dropOldNode && edge.comfyInput === comfyInputNodeKey(oldNode!)) : !(oldRole === "prompt" && edit.role !== "prompt" && edge.comfyInput === edit.key)
              && !(lastMedia && !edge.comfyInput && edge.role !== "set")));
          if (new TextEncoder().encode(JSON.stringify({ ...sourceSceneRef.current, ...snapshot(), cards: options.cardsRef.current.map(item => item === card ? { ...item, comfyCfg: nextCfg } : item), edges: links })).byteLength > SCENE_IMPORT_MAX_BYTES) throw new Error("씬이 5MiB를 넘어 입력 편집을 저장하지 못했습니다");
          reflect({ ...snapshot(), edges: links });
          input.applyCards(options.cardsRef.current.map(item => item === card ? { ...item, comfyCfg: nextCfg,
            h: Math.max(card.h ?? CARD_H, comfyMinCardHeight(nextCfg)) } : item), "persistUser");
          return true;
        } catch (error) {
          options.onComfyLayoutError?.(error instanceof Error ? error.message : "입력 역할을 전환하지 못했습니다");
          return false;
        }
      }
      if (["replaceComfyWorkflow", "saveComfyConfig", "moveComfyInsideNodes", "importComfyLayout", "resetComfyLayout"].includes(command.type)) input.flushPending();
      if (command.type === "updateComfyRuntime" || command.type === "refreshComfyMetadata" || command.type === "saveComfyOutputs")
        input.confirmPendingInput();
      return applyCanvasComfyCommand(command, { sceneId: options.sceneId, cardsRef: options.cardsRef, input, history,
        scene: { ...(sourceSceneRef.current ?? { id: options.sceneId, name: "", created_at: 0 }), ...snapshot() },
        onLayoutError: options.onComfyLayoutError });
    } else {
      if (command.type === "selectCardVariant") input.flushPending();
      else if (command.type === "synchronizeReferences" || command.type === "addKtResults" || command.type === "removeCardVariants") input.confirmPendingInput();
      const dropTrace = command.type === "addDroppedCards" ? activeNativeDropTrace : undefined;
      if (dropTrace) traceNativeDropSegment(dropTrace, "reducer_begin");
      const edit = applyCanvasEdit(snapshot(), command, generations());
      if (dropTrace) traceNativeDropSegment(dropTrace, "reducer_end");
      if (!edit) {
        if (command.type === "createMemo") finishMemo();
        if (command.type === "connectCards" || command.type === "connectSelectedCards") {
          const targets = command.type === "connectCards" ? command.pairs.map(([, to]) => to) : command.cardIds;
          if (options.cardsRef.current.some(card => card.kind === "comfy" && targets.includes(card.id)))
            options.onComfyLayoutError?.("연결할 수 없습니다 — Comfy 입력 역할·종류·중복을 확인하고 Prompt가 여러 개면 목적 점을 고르세요");
        }
        return false;
      }
      if (edit.acceptedCards?.length === 0) return { acceptedCards:edit.acceptedCards };
      if (command.type === "createStroke" || command.type === "styleStroke" || command.type === "createTable" || command.type === "editTable" || (command.type === "createNode" && command.kind === "table")
        || ("cardId" in command && options.cardsRef.current.some(card => card.id === command.cardId && card.kind === "table"))) {
        // 큰 옛 씬도 잠금을 풀어 내용을 줄일 수 있어야 한다(false가 true보다 한 바이트 길다).
        const unlocking = (command.type === "editTable" && command.action.type === "lock" && !command.action.locked)
          || (command.type === "styleStroke" && command.style.locked === false && Object.keys(command.style).length === 1);
        if (!unlocking && !tableFits(edit.snapshot, command.type === "editTable" || command.type === "styleStroke" ? command : undefined)) return false;
        if (cellKey && tableCellRef.current !== cellKey) {
          input.flushPending(); history.beginGesture(); tableCellRef.current = cellKey;
        }
      }
      reflect(edit.snapshot);
      if (command.type === "addKtResults") {
        const updated = edit.snapshot.cards.find(card => card.id === command.cardId);
        if (updated) history.propagateGenIdsToHistory(command.cardId, updated);
      }
      if (command.type === "removeCardVariants") history.pruneGenIdsFromHistory(command.cardId, new Set(command.removedIds)); // 저장보다 먼저 — 저장이 기록을 복제해 보존 슬롯에 예약한다
      if (dropTrace) traceNativeDropSegment(dropTrace, "apply_begin");
      input.applyCards(edit.snapshot.cards, edit.policy === "deferred" ? "deferUser" : edit.policy === "derived" ? "persistDerived" : "persistUser");
      if (dropTrace) traceNativeDropSegment(dropTrace, "apply_end");
      if (edit.acceptedCards) return { acceptedCards:edit.acceptedCards };
    }
    return true;
  }, [target, input.applyCards, history.propagateGenIdsToHistory]);
  const commit = useCallback((command: CanvasInputCommand): boolean => {
    const result = execute(command);
    return typeof result === "boolean" ? result : result.acceptedCards.length > 0;
  }, [execute]);
  /** null: guards stopped execution; []: D command ran and rejected every item. */
  const commitDroppedCards = useCallback((cards: SceneCard[], trace?: NativeDropTrace): CanvasDropReceipt | null => {
    const result = trace ? withNativeDropTrace(trace, () => execute({type:"addDroppedCards",cards})) : execute({type:"addDroppedCards",cards});
    return typeof result === "boolean" ? null : result;
  }, [execute]);
  const flush = (): CanvasWriteReceipt => {
    if (!current()) return { queued: false, confirmed: Promise.resolve(false) };
    options.beforeFlush?.();
    finishMemo();
    return createCanvasDocumentPort({ flushPending: () => input.flushPending() }).flush(target);
  };
  const dispose = () => {
    if (!mounted.current || live.current !== target) return;
    if (target.accountNamespace === getAccountNamespace() && options.sceneIdRef.current === target.sceneId) {
      options.beforeFlush?.();
      input.flushPending();
      initialMemoRef.current = null;
      tableCellRef.current = null;
      strokeStyleRef.current = null;
      history.endGesture();
      history.persistSceneHistory(target.sceneId);
    }
    input.cancelPendingInput();
    gestureActiveRef.current = null;
    tableBytesRef.current = null;
    mounted.current = false;
  };
  // 캔버스 창이 값을 돌려주기 전에 — 끌기 끝맺음 → 밀린 입력 확정. 그래야 돌려준 되돌리기·다시 실행 기록과 넘긴 씬이 서로 맞다.
  const settle = () => {
    if (!current()) return;
    options.beforeFlush?.();
    gestureActiveRef.current?.finish();
    input.flushPending();
    initialMemoRef.current = null;
    tableCellRef.current = null;
    strokeStyleRef.current = null;
    history.endGesture();
  };
  const lifecycle = useRef({ flush, dispose, settle }); lifecycle.current = { flush, dispose, settle };
  useLayoutEffect(() => {
    mounted.current = true;
    return () => lifecycle.current.dispose();
  }, []);
  useEffect(() => onCanvasMemoryReturn(() => lifecycle.current.settle()), []);
  useEffect(() => {
    const hide = () => { lifecycle.current.flush(); };
    const visibility = () => { if (document.visibilityState === "hidden") hide(); };
    window.addEventListener("pagehide", hide);
    document.addEventListener("visibilitychange", visibility);
    return () => { window.removeEventListener("pagehide", hide); document.removeEventListener("visibilitychange", visibility); };
  }, []);
  const source = options.sourceScene;
  useEffect(() => {
    if (!source) return;
    const cards = settleComfyRunning(source.cards, comfyRunningIn(getAccountNamespace(), source.id));
    // 묶음 모양이 아닌 항목은 버린다(손상 씬 — sceneDerive.liveSceneGroups). 멀쩡하면 같은 배열이라 바뀜 비교가 그대로다.
    const incoming = { cards, edges: freezeLegacyCollectorOrder(cards, source.edges), groups: liveSceneGroups(source.groups) };
    const switched = options.sceneIdRef.current !== source.id;
    if (switched) {
      tableBytesRef.current = null;
      tableCellRef.current = null;
      strokeStyleRef.current = null;
      input.cancelPendingInput();
      history.endGesture();
      gestureActiveRef.current = null;
      history.persistSceneHistory(options.sceneIdRef.current);
      options.sceneIdRef.current = source.id;
      history.restoreSceneHistory(source.id, incoming);
    }
    const origin = sceneSnapshotSource(incoming);
    if (!switched && origin && ownSnapshots.has(origin)) {
      // 저장 호출이 이미 Undo 기준선을 갱신했다. 늦은 자기 사본으로 판·기준선을 되감지 않는다.
      options.onReceiveScene?.(source.id, false, false);
      return;
    }
    if (tableCellRef.current && !incoming.cards.some(card => card.kind === "table" && tableCellRef.current!.startsWith(`${card.id}:`))) { tableCellRef.current = null; history.endGesture(); }
    const replaced = !switched && (incoming.cards !== options.cardsRef.current || incoming.edges !== options.edgesRef.current || incoming.groups !== options.groupsRef.current);
    // 저장소가 같은 메모를 새 객체로 돌려줘도 첫 글 묶음은 이어 간다.
    if (initialMemoRef.current && (switched || (replaced && !incoming.cards.some(card => card.id === initialMemoRef.current && card.kind === "memo")))) {
      initialMemoRef.current = null;
      tableCellRef.current = null;
      strokeStyleRef.current = null;
      history.endGesture();
    }
    if (!switched && source.comfyCardRuns) {
      for (const card of incoming.cards) {
        const previous = options.cardsRef.current.find(item => item.id === card.id);
        if (card.kind === "comfy" && source.comfyCardRuns[card.id]?.representative
          && previous?.comfyCfg?.content === card.comfyCfg?.content
          && (JSON.stringify(previous?.genIds) !== JSON.stringify(card.genIds)
            || JSON.stringify(previous?.comfyCfg?.outputs) !== JSON.stringify(card.comfyCfg?.outputs)))
          history.propagateGenIdsToHistory(card.id, card);
      }
    }
    if (switched || incoming.cards !== options.cardsRef.current) options.setCards(incoming.cards);
    if (switched || incoming.edges !== options.edgesRef.current) options.setEdges(incoming.edges);
    if (switched || incoming.groups !== options.groupsRef.current) options.setGroups(incoming.groups);
    if (replaced) {
      options.cardsRef.current = incoming.cards;
      options.edgesRef.current = incoming.edges;
      options.groupsRef.current = incoming.groups;
    }
    options.onReceiveScene?.(source.id, switched, replaced);
    const received = replaced && history.differsFromCommit(incoming); // replaced 는 참조 비교다 — 값이 같으면 기록 전체를 복제하지 않는다
    history.syncCommitBaseline(incoming);
    if (received) history.checkpointReceived();
    // scene 속성의 실제 수신에만 반응한다. 내부 편집은 이 경로로 덮어쓰지 않는다.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [source?.id, source?.cards, source?.edges, source?.groups]);
  const addReferences = (references: SceneRef[], center: { x: number; y: number }, size: { w: number; h: number }, connectToGenerationIds?: string[]) => {
    if (!current() || !userGate()) return null;
    finishMemo();
    const appended = appendSceneReferenceCards({ ...snapshot(), refs: references, center, cardWidth: size.w, cardHeight: size.h, connectToGenerationIds, makeId: uid });
    if (!appended.createdCards.length) return null;
    reflect({ ...snapshot(), edges: appended.edges });
    const cards = appended.connectedTargetIds.length ? withCanvasReferences(appended.cards, appended.edges, generations()) : appended.cards;
    input.applyCards(cards, "persistUser");
    return { createdCardIds: appended.createdCards.map(card => card.id), connectedTargetIds: appended.connectedTargetIds };
  };
  const pasteNodes = (clipboard: SceneClipboard, position?: { x: number; y: number; cardWidth: number; cardHeight: number }) => {
    if (!current() || !clipboard.cards.length || !userGate()) return null;
    finishMemo();
    const pasted = pasteSceneClipboard(options.cardsRef.current, options.edgesRef.current, clipboard, uid, undefined, position, collapsedMemberIds(options.groupsRef.current));
    if (!pasted.pastedCardIds.size) { if (pasted.reason) options.onComfyLayoutError?.(pasted.reason); return null; }
    const cards = withCanvasReferences(pasted.cards.map(card => pasted.pastedCardIds.has(card.id) && card.kind === "table" ? normalizeTableCard(card) : card), pasted.edges, generations());
    if (clipboard.cards.some(card => card.kind === "table" || card.kind === "stroke") && !tableFits({ ...snapshot(), cards, edges: pasted.edges })) return null;
    reflect({ ...snapshot(), edges: pasted.edges });
    input.applyCards(cards, "persistUser");
    return { pastedCardIds: pasted.pastedCardIds, nextClipboard: pasted.nextClipboard };
  };
  const relinkAssets = (workspaceId: string, found: Map<string, RelinkTarget>) => {
    if (!current()) return 0;
    input.flushPending();
    const result = relinkCards(options.cardsRef.current, workspaceId, found);
    if (result.changed) input.applyCards(result.cards, "persistDerived");
    history.propagateAssetRelinkToHistory(workspaceId, found);
    return result.changed;
  };
  const undo = () => { if (current() && userGate()) { options.beforeFlush?.(); finishMemo(); input.flushPending(); history.undo(); synchronizeReferences(); } };
  const redo = () => { if (current() && userGate()) { options.beforeFlush?.(); finishMemo(); input.flushPending(); history.redo(); synchronizeReferences(); } };
  const beginStrokeStyle = (id: string) => {
    if (strokeStyleRef.current === id || !current() || !userGate()) return;
    finishMemo(); input.flushPending(); history.beginGesture(); strokeStyleRef.current = id;
  };
  const endStrokeStyle = () => { if (strokeStyleRef.current) finishMemo(); };
  return { target, commit, commitDroppedCards, flush, dispose, gestures, movePreview, beginStrokeStyle, endStrokeStyle,
    snapshot: () => current() ? snapshot() : undefined, addReferences, pasteNodes, relinkAssets, undo, redo };
}
