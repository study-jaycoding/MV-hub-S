import { getAccountNamespace } from "../../lib/accountScope";
import { canvasSceneTarget, ownsScene } from "../../lib/popupWindows";
import {
  confirmSceneWrite, listScenes, listPersistedScenes, readSceneCamera, updateScenesWith,
  variantIds, importScene, mergeScenesFromBackup, type SceneSnapshot,
  type Scene, type SceneCard, type SceneEdge,
} from "../../lib/scenes";
import {
  prepareCanvasGenerationLinks, settleCanvasGenerationAttempt, discardCanvasGenerationAttempt,
  reconcileCanvasGenerationAttempts, type CanvasGenerationLink, type ResolvedCanvasGenerationLink,
} from "../../lib/canvasGenerationRecovery";
import { applyRelink, type RelinkTarget } from "./assetRefs";
import { sameSceneContent } from "../../lib/sceneAbsorb";
import { mergeCardLinksIntoScenes, type CardLink } from "../../lib/sceneCardLinks";
import { comfySceneFingerprints } from "../../lib/sceneComfyInputs";
import type { ComfyApplicationReceipt, ComfyAttemptTarget, ComfyCanvasResolution, ComfyCanvasRun, PreparedComfyAttempt, ReserveResult } from "../../lib/comfyRunState";
import { applyComfyResolution } from "./comfyCommands";

// 영속 대상은 열린 화면의 세대와 별개다. 다른 씬을 보고 있어도 원래 씬에 정산할 수 있다.
export interface CanvasTarget { readonly accountNamespace: string; readonly sceneId: string }
export type CanvasCommand =
  | { type: "resolveComfy"; resolution: ComfyCanvasResolution; canWrite: () => boolean }
  | { type: "ackComfy"; receipt: ComfyApplicationReceipt; canWrite: () => boolean }
  | { type: "submitComfy"; attemptId: string; canWrite: () => boolean }
  | { type: "discardUnsubmittedComfy"; attempt: ComfyCanvasRun; canWrite: () => boolean }
  | { type: "reserveGeneration"; links: CanvasGenerationLink[]; createdAt: number; refreshOnly?: boolean }
  | { type: "settleGeneration" | "discardGeneration"; cardId: string; generationId: string }
  | { type: "reconcileGenerations"; links: ResolvedCanvasGenerationLink[]; now: number }
  | { type: "insertPlanCards"; cards: SceneCard[]; edges: SceneEdge[]; expected: Scene }
  | { type: "appendTaskCards"; cards: SceneCard[]; receiptId: string }
  | { type: "editCardPrompt"; cardId: string; prompt: string }
  | { type: "recordCamera"; camera: Scene["camera"] }
  | { type: "linkCardResults"; cardId: string; generationIds: string[] };

export interface CanvasWriteReceipt { readonly queued: boolean; readonly confirmed: Promise<boolean>; readonly settled?: Promise<boolean> }
export interface CanvasDocumentPort {
  snapshot(target: CanvasTarget, persisted?: boolean): Scene | undefined;
  commit(target: CanvasTarget, command: CanvasCommand): CanvasWriteReceipt;
  flush(target: CanvasTarget): CanvasWriteReceipt;
  reserveComfyAttempt(target: ComfyAttemptTarget, prepared: PreparedComfyAttempt): Promise<ReserveResult>;
}

export const canvasTarget = (sceneId: string): CanvasTarget => Object.freeze({ accountNamespace: getAccountNamespace(), sceneId });
const authorized = (target: CanvasTarget) => target.accountNamespace === getAccountNamespace() && ownsScene(canvasSceneTarget(target.sceneId));
const stopped = (): CanvasWriteReceipt => ({ queued: false, confirmed: Promise.resolve(false) });

function reservation(scene: Scene | undefined, target: ComfyAttemptTarget, prepared: PreparedComfyAttempt): { result: ReserveResult; scene?: Scene } {
  const fingerprints = scene && comfySceneFingerprints(scene, prepared.cardId);
  if (!scene || !fingerprints || fingerprints.configFp !== prepared.configFp || fingerprints.inputFp !== prepared.inputFp)
    return { result: { status: "stale" } };
  const existing = scene.comfyRuns?.find(run => run.attemptId === prepared.attemptId);
  if (existing) {
    const same = existing.originHubId === target.originHubId && existing.originDeviceId === target.originDeviceId
      && (Object.keys(prepared) as (keyof PreparedComfyAttempt)[]).every(key => existing[key] === prepared[key]);
    return { result: same && existing.localState !== "applied"
      ? { status: "reserved", attempt: existing, groupSeq: existing.groupSeq } : { status: "stale" } };
  }
  if (scene.comfyRuns?.some(run => run.cardId === prepared.cardId && run.runGroupId !== prepared.runGroupId && run.localState !== "applied"
    && run.originHubId === target.originHubId && run.originDeviceId === target.originDeviceId))
    return { result: { status: "conflict" } };
  const owner = scene.comfyCardRuns?.[prepared.cardId];
  // 처리된 옛 groupId를 다시 써서 새 묶음을 앞지르지 않는다.
  if (owner?.groupId !== prepared.runGroupId && scene.comfyRuns?.some(run => run.runGroupId === prepared.runGroupId && run.cardId === prepared.cardId))
    return { result: { status: "stale" } };
  const groupSeq = owner?.groupId === prepared.runGroupId ? owner.groupSeq : (owner?.groupSeq || 0) + 1;
  const attempt: ComfyCanvasRun = { ...prepared, version: 1, originHubId: target.originHubId,
    originDeviceId: target.originDeviceId, groupSeq, localState: "reserved" };
  return { result: { status: "reserved", attempt, groupSeq }, scene: { ...scene,
    comfyRuns: [...(scene.comfyRuns || []), attempt], comfyCardRuns: { ...scene.comfyCardRuns,
      [prepared.cardId]: owner?.groupId === prepared.runGroupId ? owner : { groupId: prepared.runGroupId, groupSeq } } } };
}

/** groupSeq는 최신 문서 위 연산에서 배정한다. 큐 성공 뒤에도 실제 attempt/소유권을 확인한다. */
export async function reserveComfyAttempt(target: ComfyAttemptTarget, prepared: PreparedComfyAttempt): Promise<ReserveResult> {
  target = Object.freeze({ ...target });
  prepared = Object.freeze({ ...prepared });
  if (!authorized(target) || !target.originHubId || !target.originDeviceId || !prepared.attemptId || !prepared.runGroupId
    || !Number.isSafeInteger(prepared.copyIndex) || prepared.copyIndex < 0) return { status: "stale" };
  const initial = reservation(listScenes(null).find(scene => scene.id === target.sceneId), target, prepared);
  if (initial.result.status !== "reserved") return initial.result;
  const write = confirmSceneWrite(() => updateScenesWith(null, scenes => {
    const decision = reservation(scenes.find(scene => scene.id === target.sceneId), target, prepared);
    return decision.scene ? scenes.map(scene => scene.id === target.sceneId ? decision.scene! : scene) : null;
  }));
  if (!write.value || !await write.confirmed) return { status: "storage_failed" };
  if (!authorized(target)) return { status: "stale" };
  const persisted = listPersistedScenes(null).find(scene => scene.id === target.sceneId);
  const final = reservation(persisted, target, prepared).result;
  if (final.status !== "reserved") return final;
  const attempt = persisted?.comfyRuns?.find(run => run.attemptId === prepared.attemptId);
  const owner = persisted?.comfyCardRuns?.[prepared.cardId];
  if (!attempt || owner?.groupId !== attempt.runGroupId || owner.groupSeq !== attempt.groupSeq) return { status: "stale" };
  return { status: "reserved", attempt, groupSeq: attempt.groupSeq };
}

export function changeCanvas(scene: Scene, command: CanvasCommand): Scene | null {
  let cards = scene.cards;
  switch (command.type) {
    case "discardUnsubmittedComfy": {
      if (!command.canWrite()) return null;
      const run = scene.comfyRuns?.find(item => item.attemptId === command.attempt.attemptId);
      if (!run || run.localState === "applied" || run.receipt || JSON.stringify(run) !== JSON.stringify(command.attempt)) return scene;
      const remaining = scene.comfyRuns!.filter(item => item !== run);
      const owner = scene.comfyCardRuns?.[run.cardId];
      const settle = owner?.groupId === run.runGroupId && owner.groupSeq === run.groupSeq
        && !remaining.some(item => item.cardId === run.cardId && item.runGroupId === run.runGroupId && item.localState !== "applied");
      return { ...scene, comfyRuns: remaining, ...(settle ? { comfyCardRuns: { ...scene.comfyCardRuns,
        [run.cardId]: { ...owner, settledState: owner.representative ? "done" : "failed" } } } : {}) };
    }
    case "resolveComfy": return command.canWrite() ? applyComfyResolution(scene, command.resolution).scene : null;
    case "ackComfy": {
      if (!command.canWrite()) return null;
      const runs = scene.comfyRuns?.filter(run => run.attemptId !== command.receipt.attemptId
        || run.receipt?.resultRevision !== command.receipt.resultRevision || run.receipt?.disposition !== command.receipt.disposition);
      return runs?.length === scene.comfyRuns?.length ? scene : { ...scene, comfyRuns: runs };
    }
    case "submitComfy": {
      if (!command.canWrite()) return null;
      return { ...scene, comfyRuns: scene.comfyRuns?.map(run => run.attemptId === command.attemptId && run.localState === "reserved"
        ? { ...run, localState: "submitted" } : run) };
    }
    case "editCardPrompt": return null; // 사용자 입력은 열린 Board의 세션만 받는다.
    // 같은 카메라면 그 씬 그대로 — commit 이 쓰기 없이 접수로 끝낸다(지금 씬 값과 비교하므로 외부 카메라를 받은 뒤 옛 값으로 돌아오면 쓴다)
    case "recordCamera": return scene.camera && command.camera && scene.camera.z === command.camera.z
      && scene.camera.x === command.camera.x && scene.camera.y === command.camera.y ? scene : { ...scene, camera: command.camera };
    case "reserveGeneration":
      if (command.links.some(link => link.scene_id !== scene.id)) return null;
      if (command.refreshOnly) {
        // 재확인은 기존 자리만 연장한다. 정산·삭제된 자리를 되살리거나 대표 결과를 바꾸지 않는다.
        if (command.links.length !== 1) return null;
        const [link] = command.links;
        const card = cards.find(c => c.id === link.card_id && c.kind === "generation");
        const attempts = card?.pendingGenerationAttempts;
        const match = attempts?.find(a => a.attemptId === link.attempt_id && a.generationId === link.generation_id);
        if (!attempts || !match) return null;
        const pendingGenerationAttempts = attempts.map(a => a === match ? { ...a, createdAt: command.createdAt } : a);
        cards = cards.map(c => c === card ? { ...c, pendingGenerationAttempts } : c);
        break;
      }
      cards = prepareCanvasGenerationLinks(cards, command.links, command.createdAt).cards;
      break;
    case "settleGeneration":
      cards = settleCanvasGenerationAttempt(cards, command.cardId, command.generationId); break;
    case "discardGeneration":
      cards = discardCanvasGenerationAttempt(cards, command.cardId, command.generationId); break;
    case "reconcileGenerations":
      cards = reconcileCanvasGenerationAttempts(cards, scene.id, command.links, command.now).cards; break;
    case "insertPlanCards":
      if (!sameSceneContent(scene, command.expected)) return null;
      return { ...scene, cards: command.cards, edges: command.edges };
    case "appendTaskCards": {
      if (scene.mcpAttachmentReceipts?.includes(command.receiptId)) return scene;
      const ids = new Set(cards.map(card => card.id));
      return { ...scene, cards: [...cards, ...command.cards.filter(card => !ids.has(card.id))],
        mcpAttachmentReceipts: [...(scene.mcpAttachmentReceipts || []), command.receiptId] };
    }
    case "linkCardResults":
      cards = cards.map(card => {
        if (card.id !== command.cardId || !command.generationIds.length) return card;
        const genIds = [...variantIds(card)];
        for (const id of command.generationIds) if (!genIds.includes(id)) genIds.push(id);
        return { ...card, genIds, genId: command.generationIds[0], status: "pending" as const };
      });
      break;
    default: return null;
  }
  return cards === scene.cards ? scene : { ...scene, cards };
}

// 기존 화면 알림/목록 병합은 어댑터에 남긴다. 외부 feature에는 이 저장용 patch를 노출하지 않는다.
export function createCanvasDocumentPort(adapter: {
  flushPending: (sceneId: string) => void;
  write?: (sceneId: string, value: Partial<Pick<Scene, "cards" | "edges" | "groups" | "mcpAttachmentReceipts" | "camera">>) => boolean;
  editPrompt?: (sceneId: string, cardId: string, prompt: string) => boolean;
  changed?: (sceneId: string, executionOnly: boolean) => void;
  /** 작업본에서 그 씬의 존재·카메라만(읽기 사본 없이) — 있으면 recordCamera 가 전체 읽기·두 번째 입력 확정 없이 {camera} 만 쓴다 */
  readCamera?: (sceneId: string) => { exists: boolean; camera?: NonNullable<Scene["camera"]> };
}): CanvasDocumentPort {
  const snapshot = (target: CanvasTarget, persisted = false) => target.accountNamespace === getAccountNamespace()
    ? (persisted ? listPersistedScenes(null) : listScenes(null)).find(scene => scene.id === target.sceneId) : undefined;
  const flush = (target: CanvasTarget): CanvasWriteReceipt => {
    if (!authorized(target)) return stopped();
    // 존재 확인은 사본 없이(readSceneCamera) — 읽기 사본은 바뀐 씬마다 새로 만들어, 카메라를 막 쓴 큰 씬이면 여기서 씬 전체를 글자로 바꿨다(Codex 리뷰)
    const result = confirmSceneWrite(() => { adapter.flushPending(target.sceneId);
      return target.accountNamespace === getAccountNamespace() && readSceneCamera(null, target.sceneId).exists; });
    // 확인용 비교(작업본·확정본 씬 사본 두 벌 + JSON 두 벌)는 confirmed 를 읽을 때만 만든다 — 카메라 저장 전 확정처럼 결과를 버리는 호출이
    //  2,000장·CPU 4배에서 저장마다 100ms 넘게 붙잡았다(12-02 실측·프로파일). 바로 읽는 쪽(placePage·McpConnection)은 같은 틱에 읽어 같은 시점·결과.
    let confirmed: Promise<boolean> | undefined;
    return { queued: result.value, get confirmed() {
      return confirmed ??= result.confirmed.then(ok => result.value && ok && authorized(target)
        && JSON.stringify(snapshot(target, true)) === JSON.stringify(snapshot(target)));
    } };
  };
  return { snapshot, flush, async reserveComfyAttempt(target, prepared) {
    const result = await reserveComfyAttempt(target, prepared);
    if (authorized(target)) adapter.changed?.(target.sceneId, true);
    return result;
  }, commit(target, command) {
    if (!authorized(target)) return stopped();
    let wroteComfy = false;
    let executionOnly = true;
    const result = confirmSceneWrite(() => {
      if (command.type === "editCardPrompt") return adapter.editPrompt?.(target.sceneId, command.cardId, command.prompt) ?? false;
      if (command.type === "resolveComfy" || command.type === "ackComfy" || command.type === "submitComfy" || command.type === "discardUnsubmittedComfy") {
        if (!command.canWrite()) return false;
        const before = snapshot(target);
        if (!before) return false;
        const preview = changeCanvas(before, command);
        if (preview === before) return true;
        executionOnly = !preview || preview.cards === before.cards;
        adapter.flushPending(target.sceneId);
        if (!authorized(target) || !command.canWrite()) return false;
        wroteComfy = true;
        return updateScenesWith(null, scenes => {
          if (!authorized(target) || !command.canWrite()) return null;
          const fresh = scenes.find(scene => scene.id === target.sceneId);
          if (!fresh) return null;
          const settled = changeCanvas(fresh, command);
          return settled && settled !== fresh ? scenes.map(scene => scene.id === target.sceneId ? settled : scene) : null;
        });
      }
      // 백그라운드 재시도에서 실제 변경이 없으면 열린 보드의 입력 디바운스를 깨우지 않는다.
      if (command.type === "reconcileGenerations" || command.type === "discardGeneration" || command.type === "settleGeneration") {
        const before = snapshot(target);
        if (!before) return false;
        if (changeCanvas(before, command) === before) return true;
      }
      // 카메라 전용 — 보드(SceneBoard 래퍼)가 앞에서 입력을 확정했다. 두 번째 입력 확정·씬 전체 읽기 사본 없이 작업본의 존재·카메라만 보고
      //  같으면 쓰지 않고, 다르면 {camera} 만 쓴다(2,000장 4배에서 카메라 기록 한 번이 씬 크기만큼 무거웠다 — 2026-11-11 프로파일).
      if (command.type === "recordCamera" && adapter.readCamera && adapter.write) {
        const now = adapter.readCamera(target.sceneId);
        if (!now.exists) return false;
        const before = now.camera, after = command.camera;
        if (before && after && before.z === after.z && before.x === after.x && before.y === after.y) return true;
        return adapter.write(target.sceneId, { camera: after });
      }
      adapter.flushPending(target.sceneId);
      if (!authorized(target)) return false;
      const current = snapshot(target);
      if (!current) return false;
      const next = changeCanvas(current, command);
      if (!next) return false;
      if (next === current) return true;
      // 카메라 기록은 카메라만 보낸다 — 저장소 사본의 카드·연결 배열까지 실어 보내면 화면 활성 씬이 그 사본으로 바뀌어
      //  판이 이동이 끝날 때마다 카드 전부를 다시 그렸다(2026-11-10 실측, docs/status/캔버스_카메라저장뒤처리_2026-11-10.md R6).
      const patch = command.type === "recordCamera" ? { camera: next.camera }
        : { cards: next.cards, edges: next.edges, groups: next.groups, mcpAttachmentReceipts: next.mcpAttachmentReceipts };
      return adapter.write ? adapter.write(target.sceneId, patch) : updateScenesWith(null, scenes => {
        const fresh = scenes.find(scene => scene.id === target.sceneId);
        if (!fresh) return null;
        const settled = changeCanvas(fresh, command);
        return settled && settled !== fresh ? scenes.map(scene => scene.id === target.sceneId ? settled : scene) : null;
      });
    });
    // 보통 문서 편집과 같이 working 반영을 즉시 전달한다. 저장 대기 뒤 카드 사본을 다시
    // 전달하면 그동안 Board에서 친 미저장 입력을 덮으므로, 확정 통지는 실행 필드만 보낸다.
    if (wroteComfy && result.value && authorized(target)) adapter.changed?.(target.sceneId, executionOnly);
    return { queued: result.value, confirmed: result.confirmed.then(ok => {
      if (wroteComfy && ok && authorized(target)) adapter.changed?.(target.sceneId, true);
      return result.value && ok && authorized(target);
    }) };
  } };
}

// 파일 재연결은 여러 씬의 순수 연산 하나로 접수한다. 열린 보드·Undo 투영은 기존 어댑터가 맡는다.
export function relinkCanvasDocuments(accountNamespace: string, found: Map<string, RelinkTarget>): boolean {
  if (accountNamespace !== getAccountNamespace()) return false;
  const targets = new Set(listScenes(null).filter(scene => ownsScene(canvasSceneTarget(scene.id))).map(scene => scene.id));
  return updateScenesWith(null, current => {
    const result = applyRelink(current.filter(scene => targets.has(scene.id)), found);
    const patched = new Map(result.scenes.map(scene => [scene.id, scene]));
    return result.changed ? current.map(scene => patched.get(scene.id) ?? scene) : null;
  });
}

export function restoreCanvasCardLinks(accountNamespace: string, links: CardLink[]): boolean {
  if (accountNamespace !== getAccountNamespace()) return false;
  const targets = new Set(listScenes(null).filter(scene => ownsScene(canvasSceneTarget(scene.id))).map(scene => scene.id));
  return updateScenesWith(null, current => {
    const next = mergeCardLinksIntoScenes(current.filter(scene => targets.has(scene.id)), links);
    if (!next) return null;
    const patched = new Map(next.map(scene => [scene.id, scene]));
    return current.map(scene => patched.get(scene.id) ?? scene);
  });
}

export function importCanvasSnapshot(accountNamespace: string, snapshot: SceneSnapshot): Scene | null {
  return accountNamespace === getAccountNamespace() ? importScene(null, snapshot) : null;
}

export function restoreCanvasDocuments(accountNamespace: string, scenes: Scene[]) {
  if (accountNamespace !== getAccountNamespace()) return { ok: false, added: [] as Scene[] };
  return mergeScenesFromBackup(null, scenes);
}
