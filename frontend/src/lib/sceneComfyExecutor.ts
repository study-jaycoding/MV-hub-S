import { saveKtResult } from "./ktResult";
import { comfyRoleBindings, comfyInputNodeIdentity, comfyPhysicalInputKeys } from "./comfyWorkflow";
import { cleanComfyCutLinks, comfyRunContent, comfyNeedsDynamicInputs, comfyChangedKeys, comfyCutGraph } from "./comfyWorkflow";
import type { Generation, WorkspaceContext } from "../types";
import { sameWorkspace, UNKNOWN_WORKSPACE, workspaceMismatch } from "./workspaceContext";
import { comfyApi, ensureComfyRunMetadata, ComfyUnresolvedRunError, type ComfyOutput, type ComfyRunMedia, type ComfyCanvasSubmission } from "./comfyApi";
import type { CanvasDocumentPort } from "../features/canvas/api";
import { getAccountNamespace, getConnectionKey } from "./accountScope";
import { getApiPause, getAuthToken } from "./http";
import { canvasSceneTarget, isCanvasFloating, ownsScene } from "./popupWindows";
import { COMFY_CANVAS_RUNS_FEATURE, COMFY_INPUT_BINDING_FEATURE, COMFY_DYNAMIC_INPUTS_FEATURE, COMFY_SET_DESTINATION_FEATURE, hubHasFeature } from "./hubFeatures";
import { fetchBlob } from "./download";
import {
  prepareSceneComfyInputs,
  comfySceneFingerprints,
  sameComfyParamValues,
  samePreparedSceneComfyInputs,
  hasTextConnection,
  comfySetDestination,
  type ComfySetDestination,
  type PreparedSceneComfyInputs,
} from "./sceneComfyInputs";
import {
  randomizeExposedSeedParams,
  randomizeWorkflowSeeds,
} from "./sceneComfySeeds";
import { comfyBound, resolvePortEdges, type ComfyOutputsById } from "./sceneEdges";
import type { SceneCard, SceneComfyCfg, SceneEdge } from "./scenes";
import { assetIdentity } from "../shared/contracts/assets";
import { beginComfyAttempt } from "./sceneComfyRunningStore";
import { assertComfyPublicWorkflow, COMFY_PUBLIC_INPUT_MESSAGE } from "./comfyWorkflow";

export interface SceneComfyConfigSnapshot {
  destination?: ComfySetDestination;
  workspace?: WorkspaceContext;
  name?: string;
  content: string;
  paramValues: Record<string, string | number | boolean>;
  paramExposed?: string[];
  params?: SceneComfyCfg["params"];
  inputBindingVersion?: number;
  inputRoles?: SceneComfyCfg["inputRoles"];
  inputNodes?: SceneComfyCfg["inputNodes"];
  inputNodeOf?: SceneComfyCfg["inputNodeOf"];
  inputGroupPlan: SceneComfyCfg["inputGroupPlan"];
  cutLinks?: unknown;
}

export interface SceneComfyRunInputSnapshot extends PreparedSceneComfyInputs {
  // 배치 seed 무작위화까지 마친, 실제 Comfy API에 전달한 값. 자동 저장 메타도 이 값을 쓴다.
  executedParamValues: Record<string, string | number | boolean>;
  serverManaged?: boolean;
}

// API 요청이 시작된 뒤에는 결과물을 버리지 않는다. superseded는 현재 카드에 연결해도 되는지만 결정한다.
export interface SceneComfyExecutionResult {
  outputs: ComfyOutput[];
  inputSnapshot: SceneComfyRunInputSnapshot;
  superseded: boolean;
  serverManaged?: boolean;
}

export interface ExecuteSceneComfyOptions {
  workspace?: WorkspaceContext;
  sceneWorkspace?: WorkspaceContext;
  getLiveWorkspace?: () => WorkspaceContext;
  getLiveSceneWorkspace?: () => WorkspaceContext;
  projectId?: string;
  cardId: string;
  cards: SceneCard[];
  edges: SceneEdge[];
  genData: Record<string, Generation>;
  refParents: Record<string, string[]>;
  overlay?: ComfyOutputsById;
  varySeed: boolean;
  configSnapshot?: SceneComfyConfigSnapshot;
  getLiveCards?: () => SceneCard[];
  getLiveEdges?: () => SceneEdge[];
  getLiveGenData?: () => Record<string, Generation>;
  getLiveRefParents?: () => Record<string, string[]>;
  onRunPrepared?: (snapshot: SceneComfyRunInputSnapshot) => void | Promise<void>;
  canvas?: { sceneId: string; runGroupId: string; copyIndex: number; document: CanvasDocumentPort };
  // 실행 중 워크플로·노출 파라미터가 교체되면 이미 시작한 옛 실행 결과를 버린다.
  isRunCurrent?: () => boolean;
}

export interface SceneComfyExecutorDependencies {
  fetchMedia: (url: string, name: string) => Promise<Blob | null>;
  run: typeof comfyApi.run;
  randomizeContent: typeof randomizeWorkflowSeeds;
  randomizeParams: typeof randomizeExposedSeedParams;
  origin: typeof comfyApi.canvasOrigin;
  settings: typeof comfyApi.settings;
  parse: typeof comfyApi.parse;
}

const defaultDependencies: SceneComfyExecutorDependencies = {
  fetchMedia: fetchBlob,
  run: (...args) => comfyApi.run(...args),
  randomizeContent: randomizeWorkflowSeeds,
  randomizeParams: randomizeExposedSeedParams,
  origin: () => comfyApi.canvasOrigin(),
  settings: () => comfyApi.settings(),
  parse: (...args) => comfyApi.parse(...args),
};

export class SceneComfyRunSupersededError extends Error {
  constructor() {
    super("실행 중 Comfy 입력이 변경되었습니다");
    this.name = "SceneComfyRunSupersededError";
  }
}

export class SceneComfyWorkspaceError extends SceneComfyRunSupersededError {
  constructor() {
    super();
    this.message = "워크스페이스가 달라 Comfy 실행을 중단했습니다 — 캔버스와 현재 공간을 확인하세요";
  }
}

export const COMFY_CONFLICT_MESSAGE = "이 카드에 처리 중인 Comfy 실행이 있습니다. 완료 또는 미회수 실행 정리 후 다시 실행하세요.";
export class SceneComfyReservationError extends Error {
  constructor(readonly status: "conflict" | "stale" | "storage_failed") {
    super(status === "conflict" ? COMFY_CONFLICT_MESSAGE : status === "storage_failed"
      ? "Comfy 실행 예약을 저장하지 못했습니다. 저장 상태를 확인하세요." : "Comfy 실행 대상이 변경되어 제출하지 않았습니다.");
  }
}

// status·outputs 같은 실행 결과 필드는 비교하지 않는다. 사용자가 실행 입력 자체(content·paramValues)를
// 바꿨는지만 판정해, running/done 패치 때문에 정상 실행이 스스로 stale 처리되지 않게 한다.
export function isSceneComfyConfigCurrent(
  cards: SceneCard[],
  cardId: string,
  snapshot: SceneComfyConfigSnapshot,
): boolean {
  const card = cards.find((candidate) => candidate.id === cardId);
  return (
    card?.kind === "comfy" &&
    card.comfyCfg?.content === snapshot.content &&
    sameComfyParamValues(card.comfyCfg.paramValues, snapshot.paramValues)
    && card.comfyCfg.inputBindingVersion === snapshot.inputBindingVersion
    && sameComfyParamValues(card.comfyCfg.inputRoles, snapshot.inputRoles || {})
    && JSON.stringify(card.comfyCfg.inputGroupPlan) === JSON.stringify(snapshot.inputGroupPlan)
    && JSON.stringify(comfyInputNodeIdentity(card.comfyCfg)) === JSON.stringify(comfyInputNodeIdentity(snapshot))
    && JSON.stringify(cleanComfyCutLinks(card.comfyCfg.cutLinks, snapshot.content)) === JSON.stringify(cleanComfyCutLinks(snapshot.cutLinks, snapshot.content))
  );
}

function assertRunCurrent(options: ExecuteSceneComfyOptions, cards = options.cards): void {
  const workspace = options.workspace ?? UNKNOWN_WORKSPACE;
  if (workspaceMismatch(options.getLiveSceneWorkspace?.() ?? options.sceneWorkspace ?? UNKNOWN_WORKSPACE, workspace)
      || !sameWorkspace(workspace, options.getLiveWorkspace?.() ?? workspace)) {
    throw new SceneComfyWorkspaceError();
  }
  if ((options.isRunCurrent && !options.isRunCurrent())
    || (options.configSnapshot && !isSceneComfyConfigCurrent(cards, options.cardId, options.configSnapshot))) {
    throw new SceneComfyRunSupersededError();
  }
}

function currentPreparedInputs(
  options: ExecuteSceneComfyOptions,
  baseParams: Record<string, string | number | boolean>,
): PreparedSceneComfyInputs {
  const cards = options.getLiveCards?.() ?? options.cards;
  assertRunCurrent(options, cards);
  return prepareSceneComfyInputs(
    options.cardId,
    baseParams,
    cards,
    options.getLiveEdges?.() ?? options.edges,
    options.getLiveGenData?.() ?? options.genData,
    options.getLiveRefParents?.() ?? options.refParents,
    options.overlay,
    options.canvas ? options.canvas.document.snapshot({ accountNamespace: getAccountNamespace(), sceneId: options.canvas.sceneId })?.comfyCardRuns || {} : undefined,
  );
}

function assertPreparedInputsCurrent(
  options: ExecuteSceneComfyOptions,
  baseParams: Record<string, string | number | boolean>,
  prepared: PreparedSceneComfyInputs,
): void {
  if (!samePreparedSceneComfyInputs(prepared, currentPreparedInputs(options, baseParams))) {
    throw new SceneComfyRunSupersededError();
  }
}

// SceneBoard 상태를 직접 변경하지 않는 단일 Comfy 실행 경계.
// 필요한 미디어를 모두 확보한 뒤에만 API를 호출해 입력 슬롯이 밀리는 부분 실행을 막는다.
export async function executeSceneComfy(
  options: ExecuteSceneComfyOptions,
  dependencies: Partial<SceneComfyExecutorDependencies> = {},
): Promise<SceneComfyExecutionResult> {
  options = { ...options, workspace: { ...(options.workspace ?? UNKNOWN_WORKSPACE) } };
  assertRunCurrent(options);
  const startCfg = options.cards.find(card => card.id === options.cardId)?.comfyCfg;
  assertComfyPublicWorkflow(startCfg);
  if (!options.configSnapshot && startCfg?.content) options = { ...options, configSnapshot: {
    content: startCfg.content, paramValues: { ...startCfg.paramValues }, inputBindingVersion: startCfg.inputBindingVersion,
    paramExposed: [...(startCfg.paramExposed || [])],
    inputGroupPlan: structuredClone(startCfg.inputGroupPlan),
    inputNodes: structuredClone(startCfg.inputNodes), inputNodeOf: structuredClone(startCfg.inputNodeOf),
    inputRoles: startCfg.inputRoles ? { ...startCfg.inputRoles } : undefined, cutLinks: structuredClone(startCfg.cutLinks),
    destination: comfySetDestination(options.cardId, options.cards, options.edges, options.projectId),
  } };
  const deps = { ...defaultDependencies, ...dependencies };
  const durable = hubHasFeature(COMFY_CANVAS_RUNS_FEATURE);
  const canvas = durable ? options.canvas : undefined;
  if (durable && !canvas) throw new Error("Comfy 캔버스 저장 창구가 없습니다");
  const accountNamespace = getAccountNamespace(), connection = getConnectionKey(), token = getAuthToken();
  const target = canvas && { accountNamespace, sceneId: canvas.sceneId };
  const initialScene = target && canvas?.document.snapshot(target);
  const fingerprints = initialScene && comfySceneFingerprints({ ...initialScene, cards: options.cards, edges: options.edges }, options.cardId);
  const current = () => accountNamespace === getAccountNamespace() && connection === getConnectionKey() && token === getAuthToken()
    && !getApiPause() && !isCanvasFloating() && (!target || ownsScene(canvasSceneTarget(target.sceneId))) && (!options.isRunCurrent || options.isRunCurrent());
  const assertDurableCurrent = () => {
    if (!canvas || !target) return;
    const scene = canvas.document.snapshot(target);
    const liveCards = options.getLiveCards?.() ?? options.cards;
    const fp = scene && comfySceneFingerprints({ ...scene, cards: liveCards,
      edges: options.getLiveEdges?.() ?? options.edges }, options.cardId);
    if (!current() || !fp || !fingerprints || fp.configFp !== fingerprints.configFp || fp.inputFp !== fingerprints.inputFp)
      throw new SceneComfyRunSupersededError();
    if (options.configSnapshot && !isSceneComfyConfigCurrent(liveCards, options.cardId, options.configSnapshot))
      throw new SceneComfyRunSupersededError();
  };
  const card = options.cards.find((candidate) => candidate.id === options.cardId);
  const destination = options.configSnapshot?.destination;
  if (options.configSnapshot && JSON.stringify(destination) !== JSON.stringify(comfySetDestination(options.cardId, options.cards, options.edges, options.projectId)))
    throw new SceneComfyRunSupersededError();
  if ((destination || comfySetDestination(options.cardId, options.cards, options.edges)) && !hubHasFeature(COMFY_SET_DESTINATION_FEATURE))
    throw new Error("이 허브는 Comfy SET 목적지를 지원하지 않습니다 — 허브를 업데이트하세요");
  if (destination && destination.tags.length > 100) throw new Error(`SET 태그가 너무 많습니다 — 현재 ${destination.tags.length}개 / 최대 100개`);
  if (destination?.tags.some(tag => /[\u0000-\u001f\u007f]/.test(tag))) throw new Error("SET 태그에 제어 문자가 있습니다 — 태그를 고쳐 주세요");
  const bound = comfyBound(card?.comfyCfg);
  if (bound && !hubHasFeature(COMFY_INPUT_BINDING_FEATURE))
    throw new Error("이 허브는 Comfy 목적 칸 입력을 지원하지 않습니다 — 허브를 업데이트하세요");
  const baseContent = options.configSnapshot?.content ?? card?.comfyCfg?.content;
  const baseParams = options.configSnapshot?.paramValues ?? card?.comfyCfg?.paramValues ?? {};
  if (!baseContent) throw new Error("워크플로우가 없습니다");
  assertRunCurrent(options);
  const prepareInputs = () => prepareSceneComfyInputs(
    options.cardId,
    baseParams,
    options.cards,
    options.edges,
    options.genData,
    options.refParents,
    options.overlay,
    canvas ? initialScene?.comfyCardRuns || {} : undefined,
  );
  let initialInputs: ReturnType<typeof prepareInputs> | undefined;
  let inputError: unknown;
  try { initialInputs = prepareInputs(); }
  catch (error) {
    // 공개 사본의 빈 입력은 메타 재조회보다 먼저 막는다. 불완전한 메타 오류는 회복 뒤 다시 검사한다.
    if (error instanceof Error && error.message.startsWith(COMFY_PUBLIC_INPUT_MESSAGE)) throw error;
    inputError = error;
  }
  const recheck = ensureComfyRunMetadata(baseContent, () => {
    assertRunCurrent(options, options.getLiveCards?.() ?? options.cards);
    return current();
  }, deps.parse);
  if (recheck) {
    await recheck;
    if (!current()) throw new SceneComfyRunSupersededError();
    assertRunCurrent(options, options.getLiveCards?.() ?? options.cards);
    initialInputs = prepareInputs();
  }
  if (!initialInputs) throw inputError;
  if (bound && comfyNeedsDynamicInputs(comfyRunContent({ content: baseContent, cutLinks: options.configSnapshot?.cutLinks }), initialInputs.drivenParamValues, initialInputs.media) && !hubHasFeature(COMFY_DYNAMIC_INPUTS_FEATURE))
    throw new Error("이 허브는 늘어나는 칸·빈 미디어 입력을 지원하지 않습니다 — 허브를 업데이트하세요");
  if (bound && initialInputs.media.some(item => item.type === "audio") && (await deps.settings()).comfy_target === "cloud")
    throw new Error("Comfy Cloud 소리 업로드 지원을 확인하지 못했습니다 — 로컬 ComfyUI를 사용하세요");
  const media: ComfyRunMedia[] = [];
  for (const item of initialInputs.media) {
    assertRunCurrent(options, options.getLiveCards?.() ?? options.cards);
    const url = await saveKtResult(item.url);
    const blob = await deps.fetchMedia(url, item.name);
    if (!blob) throw new Error(`입력을 불러오지 못했습니다: ${item.name}`);
    media.push({ ...assetIdentity(item), type: item.type, name: item.name, blob,
      ...(item.target ? { target: item.target } : {}), ...(item.comfySourceIndex !== undefined ? { comfySourceIndex: item.comfySourceIndex } : {}),
      source_url: url, source_gen_id: item.source_gen_id, role: `${item.type === "audio" ? "@Audio" : item.type === "video" ? "@Video" : "@Image"}${media.filter(m => m.type === item.type).length + 1}` });
  }

  // 파일을 받는 동안 바뀐 끊김·역할·값과 그래프를 같은 최신 카드 사본으로 검사한다.
  const prepared = currentPreparedInputs(options, baseParams);
  // 이미 받은 blob과 현재 미디어 슬롯이 다르면 잘못된 파일로 실행하지 않는다. 텍스트는 위 prepared의
  // 최신값을 그대로 사용해, 다운로드 중 편집을 허용하던 기존 동작을 유지한다.
  if (!samePreparedSceneComfyInputs(initialInputs, prepared)) {
    throw new SceneComfyRunSupersededError();
  }
  const seededContent = options.varySeed ? deps.randomizeContent(baseContent) : baseContent;
  const paramValues = options.varySeed
    ? deps.randomizeParams(prepared.drivenParamValues)
    : prepared.drivenParamValues;
  const inputSnapshot: SceneComfyRunInputSnapshot = {
    // blob을 실제로 받은 최초 URL을 보존한다. 실행 직전 pending 결과의 URL만 해소된 경우에도
    // API에는 이 목록으로 전달했으므로, 라이브러리 메타도 그 실제 실행 입력과 일치해야 한다.
    media: initialInputs.media.map((item, i) => ({ ...item, url: media[i].source_url || item.url })),
    drivenParamValues: { ...prepared.drivenParamValues },
    textParamKeys: [...prepared.textParamKeys],
    inputFingerprint: prepared.inputFingerprint,
    ...(destination ? { destination: structuredClone(destination) } : {}),
    executedParamValues: { ...paramValues },
    ...(canvas ? { serverManaged: true } : {}),
  };
  if (options.onRunPrepared) {
    await options.onRunPrepared(inputSnapshot);
    assertPreparedInputsCurrent(options, baseParams, prepared);
  }
  assertDurableCurrent();
  let submission: ComfyCanvasSubmission | undefined;
  let attemptId: string | undefined;
  let releaseAttempt: (() => void) | undefined;
  let runStarted = false;
  try {
    if (canvas && target && fingerprints) {
      const origin = await deps.origin();
      assertDurableCurrent();
      attemptId = crypto.randomUUID();
      releaseAttempt = beginComfyAttempt(accountNamespace, attemptId);
      const result = await canvas.document.reserveComfyAttempt({ ...target, originHubId: origin.hub_id, originDeviceId: origin.device_id }, {
        ...fingerprints, cardId: options.cardId, attemptId, runGroupId: canvas.runGroupId, copyIndex: canvas.copyIndex,
      });
      if (result.status !== "reserved") throw new SceneComfyReservationError(result.status);
      assertDurableCurrent();
      const attempt = result.attempt;
      const owns = () => {
        const saved = canvas.document.snapshot(target, true);
        const owner = saved?.comfyCardRuns?.[attempt.cardId];
        const mark = saved?.comfyRuns?.find(run => run.attemptId === attempt.attemptId);
        const fp = saved && comfySceneFingerprints(saved, attempt.cardId);
        return current() && !!mark && mark.localState !== "applied" && mark.runGroupId === attempt.runGroupId
          && mark.cardId === attempt.cardId && mark.copyIndex === attempt.copyIndex
          && mark.originHubId === attempt.originHubId && mark.originDeviceId === attempt.originDeviceId
          && mark.groupSeq === attempt.groupSeq && mark.configFp === attempt.configFp && mark.inputFp === attempt.inputFp
          && fp?.configFp === attempt.configFp && fp.inputFp === attempt.inputFp
          && owner?.groupId === attempt.runGroupId && owner.groupSeq === attempt.groupSeq;
      };
      if (!owns()) throw new SceneComfyRunSupersededError();
      submission = { canvas_run: { attempt_id: attempt.attemptId, run_group_id: attempt.runGroupId, group_seq: attempt.groupSeq,
        copy_index: attempt.copyIndex, scene_id: target.sceneId, card_id: attempt.cardId, config_fp: attempt.configFp, input_fp: attempt.inputFp },
        save_meta: { name: options.configSnapshot?.name || card?.comfyCfg?.name || "Comfy" },
        isCurrent: () => { try { assertDurableCurrent(); return current(); } catch { return false; } } };
      // 접수 시도 기록도 서버 요청 전에 확정한다. 제출 여부가 불명확하면 복구 조회만 하고 재생성하지 않는다.
      const submitted = canvas.document.commit(target, { type: "submitComfy", attemptId: attempt.attemptId, canWrite: current });
      if (!submitted.queued || !await submitted.confirmed) throw new SceneComfyReservationError("storage_failed");
      assertDurableCurrent();
      if (!owns()) throw new SceneComfyRunSupersededError();
    }
    assertRunCurrent(options);
    const content = comfyRunContent({ content: seededContent, cutLinks: options.configSnapshot?.cutLinks });
    const map = new Map(options.cards.map(item => [item.id, item]));
    const linkedText = bound ? new Set(resolvePortEdges(map, options.edges).filter(edge => edge.to === options.cardId && edge.comfyInput)
      .flatMap(edge => comfyPhysicalInputKeys(card!.comfyCfg!, edge.comfyInput!)))
      : new Set(hasTextConnection(options.cardId, map, options.edges, options.refParents) ? prepared.textParamKeys : []);
    const cfg = { ...options.configSnapshot!, paramValues: baseParams };
    const exposed = comfyRoleBindings(cfg) ? [...(cfg.paramExposed || []), ...Object.keys(cfg.inputRoles || {})] : cfg.paramExposed;
    const editedKeys = comfyChangedKeys(comfyCutGraph({ ...cfg, paramValues: prepared.drivenParamValues }), baseParams, exposed).filter(key => key in prepared.drivenParamValues && !linkedText.has(key)
      && !(options.varySeed && ["seed", "noise_seed"].includes(key.split("|")[1]) && typeof prepared.drivenParamValues[key] === "number")).sort();
    const context = { workspace: options.workspace!, editedKeys, ...(destination ? { destination: structuredClone(destination) } : {}), isCurrent: () => {
      try { assertRunCurrent(options, options.getLiveCards?.() ?? options.cards); return current(); } catch { return false; }
    } };
    runStarted = true;
    const result = await deps.run(content, paramValues, media, destination ? destination.project_id ?? undefined : options.projectId, submission, bound ? 1 : undefined, context);
    // API 호출은 취소할 수 없지만, 완료 전에 바뀐 입력의 결과도 라이브러리에는 남긴다.
    // superseded 표식만 붙여 현재 카드 연결을 막는다.
    let superseded = false;
    try {
      assertPreparedInputsCurrent(options, baseParams, prepared);
    } catch (error) {
      if (!(error instanceof SceneComfyRunSupersededError)) throw error;
      superseded = true;
    }
    return { outputs: result.outputs, inputSnapshot, superseded, ...(submission ? { serverManaged: true } : {}) };
  } catch (error) {
    if (!runStarted && canvas && target && attemptId) {
      // 창을 넘기거나 입력이 바뀌어도, 전송하지 않은 자기 예약만 취소한다. 계정/연결은 여전히 고정한다.
      const canCleanup = () => accountNamespace === getAccountNamespace() && connection === getConnectionKey() && token === getAuthToken();
      const attempt = canCleanup() && canvas.document.snapshot(target)?.comfyRuns?.find(run => run.attemptId === attemptId);
      if (attempt) {
        try { await canvas.document.commit(target, { type: "discardUnsubmittedComfy", attempt, canWrite: canCleanup }).confirmed; }
        catch { /* 저장 불가 시 다음 복구 주기의 not_found 확인으로 정리한다. */ }
      }
    }
    if (error instanceof ComfyUnresolvedRunError) throw error;
    // 실패 응답도 입력 교체 뒤 현재 카드에 표시되면 안 된다. 교체가 아니면 원래 오류를 보존한다.
    assertPreparedInputsCurrent(options, baseParams, prepared);
    throw error;
  } finally {
    releaseAttempt?.();
  }
}
