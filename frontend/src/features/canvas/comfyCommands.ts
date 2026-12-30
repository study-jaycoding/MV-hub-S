import { comfyNodeBindings } from "../../lib/comfyWorkflow";
import { sameComfyWorkflow, strippedComfyConfig } from "../../lib/comfyWorkflow";
import { stripComfyEnvelope } from "../../lib/comfyWorkflow";
import { comfyRoleBindings, comfyInputNodesError } from "../../lib/comfyWorkflow";
import type { MutableRefObject } from "react";
import { SCENE_IMPORT_MAX_BYTES, updateScenesWith, variantIds, type Scene, type SceneCard, type SceneComfyCfg } from "../../lib/scenes";
import { comfySceneFingerprints } from "../../lib/sceneComfyInputs";
import type { ComfyApplicationReceipt, ComfyCanvasResolution } from "../../lib/comfyRunState";
import { markCardGenerationsRemoved } from "../../lib/sceneCardLinks";
import { settleCanvasGenerationAttempt } from "../../lib/canvasGenerationRecovery";
import { ownEntry } from "../../lib/ownEntry";
import { cleanComfyInputRoles, cleanComfyInsideLayout, comfyContentKey, comfySavedLayout, COMFY_LAYOUT_NODE_LIMIT, comfyEditableValue, comfyFileValues, comfyMediaInput, parseComfyWorkflow, type ComfyInsideLayout, type ComfyInputRole } from "../../lib/comfyWorkflow";
import type { useSceneInputCommit } from "../../lib/useSceneInputCommit";
import type { useSceneHistory } from "../../lib/useSceneHistory";
import { isComfyApiWorkflow } from "../../lib/comfyWorkflow";
import { comfyMinCardHeight } from "../../lib/sceneEdges";
import { CARD_H } from "../../lib/sceneDerive";

export type ComfyConfigEdit = Pick<SceneComfyCfg, "name" | "content" | "nodeCount" | "paramExposed" | "paramValues" | "params" | "inputBindingVersion" | "inputRoles" | "inputNodes" | "inputNodeOf">;

/** 즉시 응답과 재시작 복구가 공유하는 반영. 저장/ACK는 호출자가 영수증과 함께 확정한다. */
export function applyComfyResolution(scene: Scene, resolution: ComfyCanvasResolution): { scene: Scene; receipt: ComfyApplicationReceipt | null } {
  const run = scene.comfyRuns?.find(item => item.attemptId === resolution.attempt_id);
  if (!run || run.originHubId !== resolution.origin.hub_id || run.originDeviceId !== resolution.origin.device_id)
    return { scene, receipt: null };
  if (run.receipt && run.receipt.resultRevision >= resolution.result_revision)
    return { scene, receipt: run.receipt.resultRevision === resolution.result_revision ? run.receipt : null };
  if (["accepted", "running", "saving"].includes(resolution.state)) {
    const owner = scene.comfyCardRuns?.[run.cardId];
    if (owner?.groupId === run.runGroupId && owner.groupSeq === run.groupSeq && owner.settledState === "not_found")
      return { scene: { ...scene, comfyCardRuns: { ...scene.comfyCardRuns, [run.cardId]: { ...owner, settledState: undefined } } }, receipt: null };
  }
  if (["needs_collect", "not_found", "unknown", "origin_mismatch"].includes(resolution.state)) {
    const owner = scene.comfyCardRuns?.[run.cardId];
    // unknown = 서버도 접수 여부를 모른다 — 카드에는 not_found 와 같은 안내('접수 여부를 확인하지 못했습니다')
    const settled = (resolution.state === "unknown" ? "not_found" : resolution.state) as "needs_collect" | "not_found" | "origin_mismatch";
    if (!owner || owner.groupId !== run.runGroupId || owner.groupSeq !== run.groupSeq || owner.settledState === settled)
      return { scene, receipt: null };
    return { scene: { ...scene, comfyCardRuns: { ...scene.comfyCardRuns, [run.cardId]: { ...owner, settledState: settled } } }, receipt: null };
  }
  if (!["saved", "failed", "dismissed", "linked"].includes(resolution.state)) return { scene, receipt: null };
  if (resolution.state === "linked") {
    if (!resolution.disposition) return { scene, receipt: null };
    const receipt = { attemptId: run.attemptId, resultRevision: resolution.result_revision, disposition: resolution.disposition };
    return { scene: { ...scene, comfyRuns: scene.comfyRuns!.map(item => item === run ? { ...item, localState: "applied", receipt } : item) }, receipt };
  }
  const card = scene.cards.find(item => item.id === run.cardId && item.kind === "comfy");
  const fp = card && comfySceneFingerprints(scene, card.id);
  const owner = scene.comfyCardRuns?.[run.cardId];
  const matches = fp && fp.configFp === run.configFp && fp.inputFp === run.inputFp
    && owner?.groupId === run.runGroupId && owner.groupSeq === run.groupSeq;
  const disposition = !card ? "card_missing" : !matches ? "superseded" : resolution.disposition || "attached";
  const receipt: ComfyApplicationReceipt = { attemptId: run.attemptId, resultRevision: resolution.result_revision, disposition };
  let next: Scene = { ...scene, comfyRuns: scene.comfyRuns!.map(item => item === run ? { ...item, localState: "applied", receipt } : item) };
  if (disposition !== "attached" || !card || !owner) return { scene: next, receipt };

  const outputs = resolution.outputs.filter(output => output.state !== "deleted" && output.state !== "unavailable"
    && (output.generation_id || (output.kind === "text" && output.text !== undefined)));
  // 사용자가 지운 출력도 서버에서는 성공한 copy다. 다시 연결하지 않되 대표의 순서는 지킨다.
  const successful = resolution.state === "saved" && resolution.outputs.length > 0;
  const representative = successful && (owner.representative?.groupId !== run.runGroupId
    || run.copyIndex > owner.representative.copyIndex
    || (run.copyIndex === owner.representative.copyIndex && run.attemptId === owner.representative.attemptId));
  const ids = outputs.flatMap(output => output.generation_id ? [output.generation_id] : []);
  const deletedIds = new Set(resolution.outputs.filter(output => output.state === "deleted").map(output => output.generation_id));
  const genIds = [...new Set([...variantIds(card), ...ids])].filter(id => !deletedIds.has(id));
  if (outputs.length || representative) {
    const updated = { ...card, genIds,
      ...(representative ? { genId: ids[ids.length - 1] || null,
        comfyCfg: { ...card.comfyCfg, output: null, outputs: outputs.map(output => ({ kind: output.kind,
          ...(output.url ? { url: output.url } : {}),
          ...(output.text !== undefined ? { text: output.text } : {}),
          ...(output.generation_id ? { saved_generation_id: output.generation_id } : {}) })) } } : {}) };
    next = { ...next, cards: scene.cards.map(item => item === card ? updated : item) };
  }
  const current = { ...owner, ...(representative ? { representative: { groupId: run.runGroupId, copyIndex: run.copyIndex, attemptId: run.attemptId } } : {}) };
  const pending = next.comfyRuns!.some(item => item.cardId === card.id && item.runGroupId === run.runGroupId
    && item.groupSeq === run.groupSeq && item.localState !== "applied");
  next = { ...next, comfyCardRuns: { ...scene.comfyCardRuns, [card.id]: { ...current,
    ...(resolution.message ? { failureMessage: resolution.message } : {}),
    ...(pending ? {} : { settledState: current.representative ? "done" : resolution.state === "dismissed" ? "dismissed" : "failed" }) } } };
  return { scene: next, receipt };
}
export type ComfyRuntimeUpdate = Pick<SceneComfyCfg, "runId" | "status" | "error" | "output" | "outputs">;
export type CanvasComfyCommand =
  | { type: "renameComfyInputNode"; cardId: string; expectedContent: string; nodeId: string; label: string }
  | { type: "restoreComfyLinks"; cardId: string; expectedContent: string }
  | { type: "cutComfyLinks"; cardId: string; expectedContent: string; keys: string[]; roleKeys?: string[] }
  | { type: "placeComfyInputNode"; cardId: string; expectedContent: string; kind: "ref" | "text"; position?: { x: number; y: number } }
  | { type: "deleteComfyInputNodes"; cardId: string; expectedContent: string; kinds: ("ref" | "text")[]; nodeIds?: string[] }
  | { type: "setComfyInputRole"; cardId: string; expectedContent: string; key: string; inputNodeId?: string; role?: ComfyInputRole | "option"; optionOnly?: true; param?: NonNullable<SceneComfyCfg["params"]>[number] }
  | { type: "moveComfyInsideNodes"; cardId: string; expectedContent: string; positions: Record<string, { x: number; y: number }>; inputs?: ComfyInsideLayout['inputs']; inputPositions?: Record<string, { x: number; y: number }> }
  | { type: "importComfyLayout"; cardId: string; expectedContent: string; layout: ComfyInsideLayout }
  | { type: "resetComfyLayout"; cardId: string; expectedContent: string }
  | { type: "editComfyParam"; cardId: string; key: string; value?: string | number | boolean }
  | { type: "importComfyWorkflow"; cardId: string; workflow: { name: string; content: string; nodeCount: number }; imported: SceneComfyCfg }
  | { type: "replaceComfyWorkflow"; cardId: string; workflow: { name: string; content: string; nodeCount: number } }
  | { type: "saveComfyConfig"; cardId: string; cfg: ComfyConfigEdit; inputEdit?: true }
  | { type: "refreshComfyMetadata"; cardId: string; expectedContent: string; nodeCount: number; choices?: Record<string, (string | number)[]> }
  | { type: "showComfyRunning"; runs: { cardId: string; runId: number }[] }
  | { type: "updateComfyRuntime"; cardId: string; patch: ComfyRuntimeUpdate; expectedRunId?: number }
  | { type: "recoverCardGeneration"; cardId: string; generationId: string; createdAtById: Record<string, string> }
  | { type: "saveComfyOutputs"; cardId: string; expectedContent: string | undefined;
      savedResults: { url: string; generation_id: string }[]; executedOutputs?: SceneComfyCfg["outputs"] };

interface Context {
  sceneId: string;
  scene?: Scene;
  onLayoutError?: (message: string) => void;
  cardsRef: MutableRefObject<SceneCard[]>;
  input: Pick<ReturnType<typeof useSceneInputCommit>, "applyCards">;
  history: Pick<ReturnType<typeof useSceneHistory>, "propagateGenIdsToHistory">;
}

export function isCanvasComfyCommand(command: { type: string }): command is CanvasComfyCommand {
  return ["renameComfyInputNode", "restoreComfyLinks", "cutComfyLinks", "placeComfyInputNode", "deleteComfyInputNodes", "setComfyInputRole", "moveComfyInsideNodes", "importComfyLayout", "resetComfyLayout", "editComfyParam", "importComfyWorkflow", "replaceComfyWorkflow", "saveComfyConfig", "refreshComfyMetadata",
    "showComfyRunning", "updateComfyRuntime", "recoverCardGeneration", "saveComfyOutputs"].includes(command.type);
}

// 같은 실행의 저장 마킹이 붙은 출력은 마킹 없는 실행 응답으로 덮지 않는다.
export function doneOutputsPatch(currentOutputs: SceneComfyCfg["outputs"], latestOutputs: NonNullable<SceneComfyCfg["outputs"]>): ComfyRuntimeUpdate {
  const mediaUrls = latestOutputs.filter(o => (o.kind === "image" || o.kind === "video") && o.url).map(o => o.url);
  const currentUrls = new Set((currentOutputs || []).map(o => o.url).filter(Boolean));
  return mediaUrls.length > 0 && mediaUrls.every(url => currentUrls.has(url)) ? {} : { outputs: latestOutputs, output: null };
}

// 워크플로를 바꾸면 지난 워크플로의 구체적인 오류를 카드에 남기지 않는다. 소유자는 씬에 있어 카드 명령 밖에서 쓴다.
function forgetComfyFailure(sceneId: string, cardId: string): void {
  updateScenesWith(null, scenes => {
    const scene = scenes.find(item => item.id === sceneId);
    const owner = scene?.comfyCardRuns?.[cardId];
    if (!owner?.failureMessage) return null;
    const { failureMessage: _gone, ...kept } = owner;
    return scenes.map(item => item === scene ? { ...item, comfyCardRuns: { ...item.comfyCardRuns, [cardId]: kept } } : item);
  });
}

// 세션의 target 검사 뒤에만 호출한다. 소비자는 저장 방식이나 전체 카드 사본을 넘기지 않는다.
export function applyCanvasComfyCommand(command: CanvasComfyCommand, { sceneId, scene, onLayoutError, cardsRef, input, history }: Context): boolean {
  const cards = cardsRef.current;
  if (command.type === "showComfyRunning") {
    const runs = new Map(command.runs.map(run => [run.cardId, run.runId]));
    if (!cards.some(card => card.kind === "comfy" && runs.has(card.id))) return false;
    input.applyCards(cards.map(card => card.kind === "comfy" && runs.has(card.id)
      ? { ...card, comfyCfg: { ...card.comfyCfg, runId: runs.get(card.id), status: "running", error: null } } : card), "live");
    return true;
  }
  const card = cards.find(item => item.id === command.cardId);
  if (!card || (command.type !== "recoverCardGeneration" && card.kind !== "comfy")) return false;
  if (command.type === "recoverCardGeneration") {
    const added = !variantIds(card).includes(command.generationId);
    const next = settleCanvasGenerationAttempt(cards, card.id, command.generationId).map(item => {
      if (item.id !== card.id) return item;
      const genIds = [...variantIds(item)].sort((a, b) => {
        const at = ownEntry(command.createdAtById, a) || "", bt = ownEntry(command.createdAtById, b) || "";
        return at < bt ? -1 : at > bt ? 1 : 0;
      });
      return { ...item, genIds };
    });
    input.applyCards(next, "persistUser", { addedForward: added ? [{ cardId: card.id, genIds: [command.generationId] }] : undefined });
    return true;
  }
  const cfg = card.comfyCfg || {};
  if ((cfg.inputGroupPlan !== undefined || cfg.inputBindingVersion === 4)
    && ["editComfyParam", "moveComfyInsideNodes", "importComfyLayout", "resetComfyLayout", "saveComfyConfig"].includes(command.type)
    && !(command.type === "saveComfyConfig" && command.cfg.content !== undefined && !sameComfyWorkflow(cfg.content || "", command.cfg.content))) {
    const error = comfyInputNodesError(cfg);
    if (error) { onLayoutError?.(error); return false; }
  }
  let next: SceneCard;
  let mode: Parameters<Context["input"]["applyCards"]>[1] = "persistDerived";
  let removedForward: { cardId: string; genIds: string[] }[] | undefined;
  switch (command.type) {
    case "renameComfyInputNode": return false; // 전환과 이름 저장은 세션에서 한 번에 확정한다.
    case "moveComfyInsideNodes":
    case "importComfyLayout":
    case "resetComfyLayout": {
      if (cfg.content !== command.expectedContent) return false;
      const graph = parseComfyWorkflow(command.expectedContent);
      const contentKey = comfyContentKey(command.expectedContent);
      const saved = comfySavedLayout(cfg.insideLayout, contentKey);
      let layout: ComfyInsideLayout | undefined;
      if (command.type === "resetComfyLayout") {
        if (cfg.insideLayout === undefined) return false;
        if (saved?.inputs && Object.keys(saved.inputs).length) {
          layout = { v: 1, contentKey, source: "manual", nodes: {}, inputs: saved.inputs };
          if (JSON.stringify(layout) === JSON.stringify(saved)) return false;
        }
      } else {
        if (graph.nodes.length > COMFY_LAYOUT_NODE_LIMIT) {
          onLayoutError?.("노드 2000개를 넘는 배치는 저장할 수 없습니다");
          return false;
        }
        if (command.type === "importComfyLayout") {
          layout = cleanComfyInsideLayout(command.layout);
          if (layout && saved?.inputs) layout = { ...layout, inputs: saved.inputs };
        }
        else {
          const ids = new Set(graph.nodes.map((node) => node.id));
          const positions = command.positions;
          if (!positions || typeof positions !== "object" || Array.isArray(positions)
            || Object.keys(positions).some((id) => !ids.has(id))
            || (!saved && graph.nodes.some((node) => !Object.prototype.hasOwnProperty.call(positions, node.id)))) return false;
          const nodes = { ...saved?.nodes };
          for (const [id, position] of Object.entries(positions)) {
            if (!position || typeof position !== "object") return false;
            Object.defineProperty(nodes, id, { enumerable: true, configurable: true, writable: true,
              value: { ...ownEntry(nodes, id), x: position.x, y: position.y } });
          }
          layout = cleanComfyInsideLayout({ ...(saved ?? { v: 1, source: "manual", contentKey }), nodes,
            ...(command.inputs ? { inputs: { ...saved?.inputs, ...command.inputs } } : {}) });
        }
        if (!layout || layout.contentKey !== contentKey) return false;
        if (JSON.stringify(cleanComfyInsideLayout(cfg.insideLayout)) === JSON.stringify(layout) && !(command.type === "moveComfyInsideNodes" && command.inputPositions)) return false;
      }
      const nextCfg = { ...cfg };
      if (command.type === "moveComfyInsideNodes" && command.inputPositions) {
        if (!comfyNodeBindings(cfg) || comfyInputNodesError(cfg)) return false;
        if (Object.entries(command.inputPositions).some(([id, point]) => !cfg.inputNodes!.some(node => node.id === id) || !Number.isFinite(point.x) || !Number.isFinite(point.y))) return false;
        nextCfg.inputNodes = cfg.inputNodes!.map(node => ({ ...node, ...command.inputPositions![node.id] }));
      }
      if (layout) nextCfg.insideLayout = layout;
      else delete nextCfg.insideLayout;
      next = { ...card, comfyCfg: nextCfg };
      // sceneBackup/sceneNotebook과 같은 UTF-8 5MiB 상한. 반영·Undo 전에 전체 씬을 검사한다.
      if (layout && new TextEncoder().encode(JSON.stringify({ ...scene, id: sceneId,
        cards: cards.map((item) => item === card ? next : item) })).byteLength > SCENE_IMPORT_MAX_BYTES) {
        onLayoutError?.("씬이 5MiB를 넘어 노드 자리를 저장하지 못했습니다 — 기존 배치는 그대로입니다");
        return false;
      }
      mode = "persistUser";
      break;
    }
    case "editComfyParam": {
      const [id, field] = command.key.split("|");
      const node = parseComfyWorkflow(cfg.content || "").nodes.find(item => item.id === id);
      if (node && comfyMediaInput(node, field)) return false;
      if (command.value !== undefined && !comfyEditableValue(command.value)) return false;
      const paramValues = { ...cfg.paramValues };
      if (command.value === undefined) delete paramValues[command.key];
      else paramValues[command.key] = command.value;
      next = { ...card, comfyCfg: { ...cfg, paramValues } };
      next.h = Math.max(card.h ?? CARD_H, comfyMinCardHeight(next.comfyCfg));
      mode = "deferUser";
      break;
    }
    case "replaceComfyWorkflow":
    case "saveComfyConfig": {
      const edit: ComfyConfigEdit = {};
      if (command.type === "replaceComfyWorkflow") {
        const { name, nodeCount } = command.workflow;
        const content = stripComfyEnvelope(command.workflow.content);
        if (sameComfyWorkflow(cfg.content || "", command.workflow.content) && cfg.inputGroupPlan === undefined && cfg.inputBindingVersion !== 4) {
          next = { ...card, comfyCfg: { ...strippedComfyConfig(cfg), name, content, nodeCount } };
          const layout = comfySavedLayout(cfg.insideLayout, comfyContentKey(cfg.content || ""));
          if (layout && content !== cfg.content) next.comfyCfg!.insideLayout = { ...layout, contentKey: comfyContentKey(content) };
          next.h = Math.max(card.h ?? CARD_H, comfyMinCardHeight(next.comfyCfg));
          if (isComfyApiWorkflow(content) && content === cfg.content) {
            delete next.comfyCfg!.comfyPublic;
            if (cfg.comfyPublic?.reason === "unparsed") { next.comfyCfg!.error = null; next.comfyCfg!.status = "idle"; }
          }
          mode = "persistUser";
          break;
        }
        Object.assign(edit, { name, content, nodeCount, paramExposed: [], paramValues: {}, params: [], ...(comfyRoleBindings(cfg) ? { inputRoles: {} } : {}) });
      } else {
        // 구조적으로 넓은 모달 값이 들어와도 실행상태/출력은 편집 필드가 아니다.
        for (const key of ["name", "content", "nodeCount", "paramExposed", "paramValues", "params", "inputBindingVersion", "inputRoles", "inputNodes", "inputNodeOf"] as const) {
          if (key === "inputBindingVersion" && command.cfg[key] !== 1 && command.cfg[key] !== 2 && command.cfg[key] !== 3 && command.cfg[key] !== 4) continue;
          if (key === "inputRoles" && command.cfg[key] !== undefined && !comfyNodeBindings(command.cfg) && !comfyNodeBindings(cfg)) { edit.inputRoles = cleanComfyInputRoles(command.cfg[key]); continue; }
          if (Object.prototype.hasOwnProperty.call(command.cfg, key)) Object.assign(edit, { [key]: command.cfg[key] });
        }
      }
      const rawEditedContent = Object.prototype.hasOwnProperty.call(edit, "content") ? edit.content : cfg.content;
      const editedContent = stripComfyEnvelope(rawEditedContent || "");
      const changed = !sameComfyWorkflow(cfg.content || "", rawEditedContent || "");
      if (rawEditedContent !== editedContent || (!changed && cfg.content !== stripComfyEnvelope(cfg.content || ""))) {
        edit.content = editedContent;
      }
      if (!changed && comfyRoleBindings(cfg) && (command.type === "replaceComfyWorkflow" || !command.inputEdit)) {
        // [P]는 역할 편집이 아니다. Prompt 메타도 남겨 실행·표시가 같은 목록을 읽는다.
        edit.inputBindingVersion = cfg.inputBindingVersion;
        edit.inputRoles = cfg.inputRoles;
        if (comfyNodeBindings(cfg)) { edit.inputNodes = cfg.inputNodes; edit.inputNodeOf = cfg.inputNodeOf; }
        if (edit.paramExposed) edit.paramExposed = edit.paramExposed.filter(key => !cfg.inputRoles?.[key]);
        if (edit.params) edit.params = [...edit.params.filter(param => !cfg.inputRoles?.[param.key]),
          ...(cfg.params || []).filter(param => cfg.inputRoles?.[param.key] === "prompt")];
      }
      if (changed && cfg.inputRoles !== undefined) edit.inputRoles = {};
      if (changed && comfyNodeBindings(cfg)) { edit.inputNodes = []; edit.inputNodeOf = {}; }
      // [P]는 값 편집기가 아니다. 저장 순간의 수동값 전체를 보존해 오래 열린 창의 사본을 받지 않는다.
      const values: Record<string, string | number | boolean> = changed ? {} : Object.fromEntries(Object.entries(cfg.paramValues ?? {}).filter(([, value]) => comfyEditableValue(value)));
      const graph = parseComfyWorkflow(editedContent || "");
      const mediaKeys = new Set(graph.nodes.flatMap(node => node.inputs.filter(input => comfyMediaInput(node, input.field)).map(input => `${node.id}|${input.field}`)));
      if (!changed && command.type === "saveComfyConfig" && !command.inputEdit && edit.paramExposed)
        edit.paramExposed = [...new Set([...edit.paramExposed, ...(cfg.paramExposed || []).filter(key => mediaKeys.has(key))])];
      if (changed && graph.drawable && edit.paramExposed) edit.paramExposed = edit.paramExposed.filter(key => graph.nodes.some(node => node.inputs.some(input => `${node.id}|${input.field}` === key)));
      if (edit.params) edit.params = edit.params.filter(param => !mediaKeys.has(param.key));
      for (const key of mediaKeys) delete values[key];
      // 노출한 칸에 값이 없으면 워크플로 파일 값으로 채운다(옛 [P] 저장 규칙) — 저장 프롬프트·텍스트 전달(sceneComfyLibrary·comfyInputPromptTextOf)이
      //  노출 칸 값을 paramValues 에서 읽는다. 파일 값과 같아 주황·'안에서 고친 값' 에는 안 잡힌다.
      if (edit.paramExposed?.length) {
        const fileValues = comfyFileValues(parseComfyWorkflow(editedContent || ""));
        for (const key of edit.paramExposed) {
          if (mediaKeys.has(key)) continue;
          const value = ownEntry(fileValues, key);
          if (value !== undefined && ownEntry(values, key) === undefined) values[key] = value;
        }
      }
      edit.paramValues = values;
      next = { ...card, comfyCfg: { ...(changed ? cfg : strippedComfyConfig(cfg)), ...edit } };
      if (isComfyApiWorkflow(editedContent || "") && (command.type === "replaceComfyWorkflow"
        || (command.type === "saveComfyConfig" && !command.inputEdit && changed))) {
        delete next.comfyCfg!.comfyPublic;
        if (cfg.comfyPublic?.reason === "unparsed") { next.comfyCfg!.error = null; next.comfyCfg!.status = "idle"; }
      }
      if (next.comfyCfg && comfyRoleBindings(next.comfyCfg)) {
        next.comfyCfg.paramExposed = next.comfyCfg.paramExposed?.filter(key => !next.comfyCfg?.inputRoles?.[key]);
      }
      if (command.type === "replaceComfyWorkflow" || changed) {
        delete next.comfyCfg!.inputGroupPlan;
        if (next.comfyCfg!.inputBindingVersion === 4) {
          next.comfyCfg!.inputBindingVersion = 3;
          next.comfyCfg!.inputNodes = []; next.comfyCfg!.inputNodeOf = {}; next.comfyCfg!.inputRoles = {};
        }
      }
      if (command.type === "saveComfyConfig" && (next.comfyCfg!.inputGroupPlan !== undefined || next.comfyCfg!.inputBindingVersion === 4)) {
        const error = comfyInputNodesError(next.comfyCfg!);
        if (error) { onLayoutError?.(error); return false; }
      }
      next.h = Math.max(card.h ?? CARD_H, comfyMinCardHeight(next.comfyCfg));
      if (changed) {
        delete next.comfyCfg!.insideLayout;
        delete next.comfyCfg!.cutLinks;
        const genIds = variantIds(card).filter(Boolean);
        removedForward = genIds.length ? [{ cardId: card.id, genIds }] : [];
        if (genIds.length) void markCardGenerationsRemoved(sceneId, card.id, genIds);
        next = { ...next, genId: null, genIds: [], comfyCfg: { ...next.comfyCfg, outputs: [], output: null, status: "idle", error: null } };
        forgetComfyFailure(sceneId, card.id);
      }
      mode = "persistUser";
      break;
    }
    case "importComfyWorkflow": return false; // 카드·입력 선을 세션에서 함께 바꾼다.
    case "restoreComfyLinks":
    case "cutComfyLinks":
    case "placeComfyInputNode":
    case "deleteComfyInputNodes":
    case "setComfyInputRole": return false; // 세션에서 카드·선 원자 편집으로 처리한다.
    case "refreshComfyMetadata": {
      if (cfg.content !== command.expectedContent) return false;
      // 칸을 켤 때 ComfyUI 정보를 못 받아 목록 없이 저장된 칸 — 다시 읽을 때 받은 목록으로 채운다(Jay 11-26). 못 받은 칸은 그대로.
      const params = cfg.params?.map((param) => {
        const choices = command.choices && ownEntry(command.choices, param.key);
        return choices?.length ? { ...param, choices } : param;
      });
      next = { ...card, comfyCfg: { ...cfg, nodeCount: command.nodeCount, status: "idle", error: null, ...(params ? { params } : {}) } };
      break;
    }
    case "updateComfyRuntime": {
      if (command.expectedRunId !== undefined && cfg.runId !== command.expectedRunId) return false;
      const patch: ComfyRuntimeUpdate = {};
      for (const key of ["runId", "status", "error", "output", "outputs"] as const) {
        if (Object.prototype.hasOwnProperty.call(command.patch, key)) Object.assign(patch, { [key]: command.patch[key] });
      }
      if (patch.status === "done" && patch.outputs) {
        const { outputs, output: _output, ...rest } = patch;
        next = { ...card, comfyCfg: { ...cfg, ...rest, ...doneOutputsPatch(cfg.outputs, outputs) } };
      } else next = { ...card, comfyCfg: { ...cfg, ...patch } };
      break;
    }
    case "saveComfyOutputs": {
      if (cfg.content !== command.expectedContent) return false;
      const byUrl = new Map(command.savedResults.map(saved => [saved.url, saved.generation_id]));
      const savedIds = command.savedResults.map(saved => saved.generation_id);
      const outputs = (command.executedOutputs ?? cfg.outputs ?? []).map(output => output.url && byUrl.has(output.url)
        ? { ...output, saved_generation_id: byUrl.get(output.url) } : output);
      const genIds = variantIds(card); // 옛 씬의 genId 만 있는 카드도 지난 결과를 잃지 않게
      for (const id of savedIds) if (id && !genIds.includes(id)) genIds.push(id);
      next = { ...card, genIds, genId: savedIds[savedIds.length - 1] || card.genId || genIds[genIds.length - 1] || null,
        comfyCfg: { ...cfg, outputs } };
      break;
    }
  }
  input.applyCards(cards.map(item => item.id === card.id ? next : item), mode, removedForward ? { removedForward } : undefined);
  if (command.type === "saveComfyOutputs") history.propagateGenIdsToHistory(card.id, next);
  return true;
}
