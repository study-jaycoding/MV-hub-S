// 씬 저장소 — IndexedDB. localStorage(출처당 약 5MB 고정)를 대신한다.
//
// 왜: 씬은 전부 localStorage 에 있었고, 큰 씬 9개면 5MB 가 찼다. 차면 저장이 실패하는데 화면은
// 조용히 저장본으로 되돌아가, 쓰는 사람에겐 "연결이 안 되는 버그"로 보였다(2026-10-07 신고).
// IndexedDB 는 같은 프로필 폴더 안이지만 한도가 디스크 여유 기준이라 그 벽이 없다.
//
// ── 구조: "동기 얼굴 + 연산 재생" (Codex 합의 2026-10-07) ─────────────────────────────
// 앱 계층(App·SceneBoard·useSceneCoordination)은 전부 **"저장은 그 틱에 끝난다"** 를 전제로 짜여 있다.
// 처음에는 쓰기를 Promise 로 바꿔 앱 계층이 기다리게 했는데, 그 전제를 앱 곳곳에서 깨다 보니 리뷰마다
// 새 경쟁이 나왔다(누적 26건: 방금 친 글이 낡은 카드 배열에 덮임·늦은 저장 응답이 새 편집을 되돌림…).
// 그래서 비동기를 **이 모듈 안에 가둔다**:
//
//   confirmed  IndexedDB 에 확정된 내용
//   pending    working 에는 적용됐지만 아직 확정 안 된 '연산'(mutator 함수) 목록
//   working    confirmed 에 pending 을 차례로 적용한 것 — **앱이 읽고 쓰는 값(동기)**
//
//  · 쓰기 = 연산을 working 에 **동기로** 적용하고(종전과 같은 틱), 같은 연산을 pending 에 넣는다.
//  · flush = 한 readwrite 트랜잭션에서 **저장소의 최신 내용을 읽어 pending 을 순서대로 재생**하고 쓴다.
//    다른 창의 변경 위에 얹히므로 서로 덮지 않는다. 끝나면 confirmed 를 갈고 working 을 다시 계산한다.
//  · 실패하면 pending 을 그대로 두고 알린 뒤 간격을 늘려 다시 시도한다. working(화면)은 건드리지 않는다.
//
// 지켜야 할 것:
//  · **동기 성공 = working 반영 성공**이다. 영속화 성공은 연산별 Promise(captureSceneOps)로만 안다.
//  · **연산은 순수**하다 — id·시각·계정·입력은 접수 때 고정해 넣는다. 재생은 두 번 이상 일어난다.
//  · **미러·복구 판정은 confirmed 만 본다.** 화면에 보인다는 이유로 바깥 상태를 확정하지 않는다.
//
// 그 밖(종전 합의 그대로):
//  · 옛 저장소(localStorage)는 지우지 않는다 — 앱 업데이트가 옛 창을 닫아 주지 않으므로(브라우저 창은
//    일부러 업데이트 대상 밖에서 돈다), 지우면 살아남은 옛 창이 깨진다. 대신 그 변경을 흡수한다(sceneAbsorb).
//  · 이관 표식을 바깥(옛 저장소·쿠키)에도 둔다 — IDB 안에만 두면 IDB 가 통째로 사라졌을 때 표식도
//    함께 사라져, 낡은 옛 저장소를 '처음 이관'으로 착각해 최신인 양 되살린다.
import { planAbsorption, sameSceneContent, type SceneAbsorbConflict, type SceneAbsorbPlan } from "./sceneAbsorb";
import type { Scene, ScenesByProject } from "./scenes";
import { cleanSceneComfyBindings } from "./comfyWorkflow";
import { hubHasFeature } from "./hubFeatures";
import { sha256Js } from "./editShare";

const DB_NAME = "mvhub-scenes";
// 2 = 씬별 키 배치(아래 '씬별 키'). ★object store 는 그대로지만 버전을 올린다. 옛 배치(씬 전체가 한 키)를 쓰는
//  창이 같이 떠 있으면, 그 창은 지워진 옛 키를 다시 만들어 "확정됐다"고 알리고 새 창은 그 키를 읽지 않는다
//  (Codex 설계 검토). 버전을 올리면 둘이 동시에 열리지 못한다 — 옛 창이 닫힐 때까지 새 창의 열기가 막히고
//  (부팅 오류 화면이 "다른 창을 닫으라"고 안내한다), 올라간 뒤에는 옛 판이 낮은 버전으로 열지 못한다.
const DB_VERSION = 2;
const STORE = "kv";
const K_LEGACY_SCENES = "scenes"; // 옛 배치 — 씬 묶음 전체가 한 값. 열 때 씬별 키로 풀고 지운다
const K_LAYOUT = "layout"; // 2 = 씬별 키 배치로 초기화가 끝났다
const K_VERSION = "version"; // 씬/공책 판·의도가 바뀔 때마다 1씩 — 다른 창이 그사이 썼는지 값싸게 안다
const K_BASE = "absorbBase"; // 마지막으로 처리한 옛 저장소 내용(흡수 판정의 B)
const K_GENERATION = "generation"; // 이관 세대 — 바깥 표식과 짝을 이룬다
const K_CONFLICTS = "conflicts"; // 해결 전까지 남겨 두는 흡수 충돌
const K_MIGRATION = "migrationInfo"; // 옛 저장소에서 처음 옮길 때의 진단 기록(한 번만 쓴다)
/** 옛 저장소에 두는 바깥 표식의 키. */
export const LEGACY_GENERATION_KEY = "ch.scenes.migration";

/** 바깥 이관 표식. pending=시작했지만 아직 확정 안 됨, committed=끝남. 둘을 구분하지 않으면
 *  "첫 이관이 끊긴 것"과 "이관 뒤 IDB 가 사라진 것"을 섞어, 빈 상태를 성공으로 열어 버린다. */
export interface LegacyMark {
  state: "pending" | "committed";
  generation: string;
}

type StoreValues = Record<string, unknown>;
type Entries = Array<[string, unknown]>;

let db: IDBDatabase | null = null;
// IndexedDB 가 아예 없는 런타임(브라우저가 아닌 곳 — 시험의 jsdom)용 대체 저장. ★브라우저에서는
// 시크릿 창·사이트 데이터 차단이어도 indexedDB 자체는 존재하고 open 이 실패하므로, 이 경로로
// 빠지지 않는다(그때는 'failed' 로 오류 화면). 즉 제품에서 조용히 메모리에 저장하는 일은 없다.
let memory: Map<string, unknown> | null = null;
let ready = false;

let confirmed: ScenesByProject = {};
let confirmedVersion = 0;
// pagehide는 IDB 읽기를 기다릴 수 없다. 성공한 트랜잭션에서 본 판만 닫기 전송에 쓴다.
let confirmedNotebookMeta: StoreValues | null = null;
// 메모리의 confirmed 를 저장소 내용으로 믿어도 되는가. 평소 저장은 버전 숫자만 읽고 confirmed 를 기준으로 쓰는데,
// **연결이 끊겼다 다시 이어지면 믿지 않는다** — 그사이 저장소가 지워지고 다른 창이 새로 만들었을 수 있고, 새 저장소의
// 버전 숫자는 우연히 같을 수 있다. 그때 옛 confirmed 를 기준으로 쓰면 씬 키만 쓰고 순서 키는 안 써서, 확정됐다고
// 알린 씬이 다른 창에는 없다(Codex 코드 리뷰 P1). 참이면 다음 트랜잭션이 전체를 다시 읽는다.
let baselineStale = false;
let working: ScenesByProject = {};
let conflictList: SceneAbsorbConflict[] = [];

interface PendingOp {
  ownership: Record<string, string>;
  touches: SceneTarget[];
  acceptedDelta: SceneAbsorbConflict[];
  preservation?: SceneAbsorbConflict[];
  deferred?: boolean;
  intentId: string;
  leaseGenerations: Record<string, string | null>;
  mutate: (all: ScenesByProject, generations: Readonly<Record<string, string | null>>) => void;
  /** true 면 working 에 미리 반영하지 않는다 — 확정된 뒤에만 보인다(계정 귀속처럼 '먼저 보이면 안 되는' 변경). */
  confirmedOnly: boolean;
  waiters: Array<(ok: boolean) => void>;
  poisoned?: boolean;
  /** 같은 slot 의 다음 연산을 여기에 합칠 수 있다(applySceneOp 의 merge). */
  slot?: string;
  absorb?: (patch: unknown) => void;
  /** 같은 family 의 이웃 연산끼리는 slot 이 달라도 입력을 합칠 수 있다(compactPending) — peek 는 지금까지 합친 입력. */
  family?: string;
  peek?: () => unknown;
  /** 저장으로 떠났다 — 이 뒤로는 합치지 않는다(이미 계산해 쓴 뒤에 합치면 그 입력이 사라진다). */
  flying?: boolean;
  /** 메인 창이 넘겨받았다(markSceneWritesHanded) — 이미 출발한 실행도 재생하지 않는다. */
  handed?: boolean;
  /** 닫히는 창이 넘긴 변경 — 떠 있는 동안에도 저장한다. */
  handover?: boolean;
  /** 캔버스가 다른 창에 떴다 — 재생하지 않고 충돌 목록으로 옮긴다(setAsidePendingWrites). 떠 있음이 끝나도 남는다. */
  aside?: boolean;
  /** 실제로 확정되거나 넘겨질 때만 끝나는 대기 — waiters 와 달리 일시 실패에는 답하지 않는다(pendingSceneWritesConfirmed). */
  durable?: Array<(ok: boolean) => void>;
}
let pending: PendingOp[] = [];

export interface SceneBase { history: string; rev: number; hash: string }
export interface SceneIntent { intentId: string; base: SceneBase | null }
export interface SceneOrderBase { history: string; rev: number }
export interface SceneOrderState { base: SceneOrderBase | null; dirty: string | null }
export const notebookKey = (...parts: string[]): string => JSON.stringify(parts);
const NOTEBOOK_PREFIXES = ["b", "d", "r", "ob", "nj"];
const isNotebookMeta = (key: string): boolean => NOTEBOOK_PREFIXES.some((kind) => key.startsWith(`["${kind}",`));
let intentSequence = 0;
// 공유 서버의 HTTP 주소/옛 브라우저에서는 randomUUID가 없을 수 있다. 인증 토큰이 아닌 재시도 식별자다.
export function newSceneIntentId(): string {
  if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID();
  const random = globalThis.crypto?.getRandomValues
    ? Array.from(globalThis.crypto.getRandomValues(new Uint32Array(4)), (value) => value.toString(16)).join("-")
    : `${Math.random().toString(36).slice(2)}-${Math.random().toString(36).slice(2)}`;
  return `${Date.now().toString(36)}-${++intentSequence}-${random}`;
}

// 임대 흐름은 3단계가 연결한다. undefined = 종전 모드, null = 공책 모드이지만 임대 없음.
let leaseGenerations: Record<string, string | null> = {};
const notebookWriteHolds = new Map<string, number>();
const notebookHoldListeners = new Set<(account: string, held: boolean) => void>();
export const isNotebookWriteHeld = (account: string): boolean => !!notebookWriteHolds.get(account);
export function subscribeNotebookWriteHold(fn: (account: string, held: boolean) => void): () => void {
  notebookHoldListeners.add(fn); return () => { notebookHoldListeners.delete(fn); };
}
/** 첫 시작/합류만 쓰기 입구를 잠근다. 다른 계정·허브 조건부 연산은 막지 않는다. */
export function holdNotebookWrites(account: string): () => void {
  if (!notebookWriteHolds.has(account)) notebookHoldListeners.forEach((fn) => fn(account, true));
  notebookWriteHolds.set(account, (notebookWriteHolds.get(account) ?? 0) + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const remaining = (notebookWriteHolds.get(account) ?? 1) - 1;
    if (remaining) notebookWriteHolds.set(account, remaining);
    else { notebookWriteHolds.delete(account); notebookHoldListeners.forEach((fn) => fn(account, false)); }
  };
}
export function setSceneLeaseGeneration(account: string, generation: string | null): void {
  leaseGenerations = { ...leaseGenerations, [account]: generation };
}
export function sceneLeaseGeneration(bucket: string): string | null | undefined {
  return leaseGenerations[bucket.split("::")[0]];
}

// 순수 연산을 재생한 직후의 차이에서 의도를 기록한다. 묶음 전체의 차이만 보면 삭제→되돌리기가 사라진다.
function recordNotebookChanges(before: ScenesByProject, after: ScenesByProject, meta: StoreValues, intentId: string): void {
  for (const bucket of new Set([...Object.keys(before), ...Object.keys(after)])) {
    if (before[bucket] === after[bucket]) continue;
    const was = before[bucket] ?? [];
    const now = after[bucket] ?? [];
    const oldIds = new Set(was.map((scene) => scene.id));
    const newIds = new Set(now.map((scene) => scene.id));
    for (const id of oldIds) if (!newIds.has(id)) {
      meta[notebookKey("d", bucket, id)] = { intentId, base: meta[notebookKey("b", bucket, id)] ?? null };
      delete meta[notebookKey("r", bucket, id)];
    }
    for (const id of newIds) if (!oldIds.has(id)) {
      const base = meta[notebookKey("b", bucket, id)] ?? null;
      // 삭제 확인 뒤 d가 없어져도, 같은 id의 판이 남아 있으면 명시적 되살리기다.
      if (base || meta[notebookKey("d", bucket, id)]) {
        meta[notebookKey("r", bucket, id)] = { intentId, base };
        delete meta[notebookKey("d", bucket, id)];
      }
    }
    if (!sameIds(was, now)) {
      const key = notebookKey("ob", bucket);
      meta[key] = { base: (meta[key] as SceneOrderState | undefined)?.base ?? null, dirty: intentId };
    }
  }
}

/** 부팅 게이트가 끝났는가. false 면 읽은 값을 믿을 수 없다(빈 데이터로 오해하면 안 된다). */
export const sceneStoreReady = (): boolean => ready;
/** 자동으로 정하지 못해 남겨 둔 흡수 충돌(확정본). */
export const sceneStoreConflicts = (): SceneAbsorbConflict[] => conflictList;
/** 아직 저장소에 확정되지 않은 변경이 있는가(화면의 '저장 안 됨' 표시용). */
export const sceneStoreHasPending = (): boolean => pending.length > 0;
/** 맨 끝 대기 연산이 **지금 합칠 수 있는** 연산일 때 그 merge 슬롯(아니면 undefined) — 카메라 기록이 바로 앞의 같은 씬 내용 연산에 합쳐질지
 *  고를 때만 쓴다(scenes.updateSceneCamera). 조건은 applySceneOp 의 합치기(host)와 같아야 한다 — 저장으로 떠났거나(flying) 비켜 둔(aside)·인계
 *  연산이면 합쳐지지 않으므로, 그 뒤의 카메라는 카메라 슬롯에 남아 '카메라만' 확정으로 분류된다. */
export const lastPendingSceneSlot = (): string | undefined => {
  const last = pending[pending.length - 1];
  return last?.absorb && !last.flying && !last.aside && !last.handover ? last.slot : undefined;
};

// 캔버스가 다른 창에 떠 있는 동안 이 창은 씬을 쓰지 않는다 — 씬은 그 창만 쓴다(docs/status/캔버스_분리창_한곳쓰기_2026-10-31.md).
// 판단은 sceneBoot 가 달아 준다(이 모듈은 창을 모른다).
let writesPaused: () => boolean = () => false;
export function setSceneWriteGate(paused: () => boolean): void {
  writesPaused = paused;
}

export interface SceneTarget { account: string; bucket: string; sceneId: string }
export interface SceneChanges {
  changed: Array<{ target: SceneTarget; before: Scene; after: Scene }>;
  created: SceneTarget[];
  removed: SceneTarget[];
  orders: string[];
  buckets: string[];
}
const targetOf = (bucket: string, sceneId: string): SceneTarget => ({ account: bucket.split("::")[0], bucket, sceneId });
export const sceneTargetKey = (target: SceneTarget): string => JSON.stringify([target.account, target.bucket, target.sceneId]);
export function sceneChanges(before: ScenesByProject, after: ScenesByProject): SceneChanges {
  const out: SceneChanges = { changed: [], created: [], removed: [], orders: [], buckets: [] };
  for (const bucket of new Set([...Object.keys(before), ...Object.keys(after)])) {
    if (before[bucket] === after[bucket]) continue;
    if ((bucket in before) !== (bucket in after)) out.buckets.push(bucket);
    const was = new Map((before[bucket] ?? []).map(scene => [scene.id, scene]));
    const now = new Map((after[bucket] ?? []).map(scene => [scene.id, scene]));
    for (const [id, scene] of now) {
      const target = targetOf(bucket, id), old = was.get(id);
      if (!old) out.created.push(target);
      else if (old !== scene) out.changed.push({ target, before: old, after: scene });
    }
    for (const id of was.keys()) if (!now.has(id)) out.removed.push(targetOf(bucket, id));
    if (!sameIds(before[bucket] ?? [], after[bucket] ?? [])) out.orders.push(bucket);
  }
  return out;
}
let ownershipGate: (changes: SceneChanges, handover: boolean, replay?: boolean, direct?: boolean, unloadRecovery?: boolean) => boolean = () => true;
let ownershipStamp: (target: SceneTarget) => string = () => "";
let managementGate: (full: boolean) => boolean = () => true;
export function setSceneManagementGate(allows: typeof managementGate): void { managementGate = allows; }
let notebookOwnershipBlocked = false;
export function takeNotebookOwnershipBlock(): boolean { const blocked = notebookOwnershipBlocked; notebookOwnershipBlocked = false; return blocked; }
export function setSceneOwnershipGate(
  allows: typeof ownershipGate,
  stamp: typeof ownershipStamp = () => "",
): void { ownershipGate = allows; ownershipStamp = stamp; }
const changedTargets = (changes: SceneChanges): SceneTarget[] => [...changes.changed.map(item => item.target), ...changes.created, ...changes.removed];
function allowedChanges(before: ScenesByProject, after: ScenesByProject, op?: PendingOp, direct = false, unloadRecovery = false): boolean {
  const changes = sceneChanges(before, after);
  return ownershipGate(changes, !!op?.handover, !!op, direct, unloadRecovery)
    && (!op || Object.entries(op.ownership).every(([key, stamp]) => {
      const [account, bucket, sceneId] = JSON.parse(key) as string[];
      return ownershipStamp({ account, bucket, sceneId }) === stamp;
    }));
}
function replayOwned(all: ScenesByProject, op: PendingOp): void {
  if (op.aside || op.handed) return;
  const before = { ...all };
  try { op.mutate(all, leaseGenerations); }
  catch (error) { restoreBuckets(all, before); throw error; }
  if (!allowedChanges(before, all, op)) { preserveOp(op, before, all); restoreBuckets(all, before); }
}
function sameOpEffect(before: ScenesByProject, intended: ScenesByProject, actual: ScenesByProject): boolean {
  const changes = sceneChanges(before, intended);
  return changedTargets(changes).every(target => JSON.stringify(intended[target.bucket]?.find(scene => scene.id === target.sceneId))
      === JSON.stringify(actual[target.bucket]?.find(scene => scene.id === target.sceneId)))
    && changes.orders.every(bucket => JSON.stringify(intended[bucket]?.map(scene => scene.id)) === JSON.stringify(actual[bucket]?.map(scene => scene.id)))
    && changes.buckets.every(bucket => (bucket in intended) === (bucket in actual));
}
function preserveOp(op: PendingOp, before: ScenesByProject, after: ScenesByProject): void {
  if (op.confirmedOnly) return;
  op.aside = true;
  if (op.preservation) return;
  op.preservation = mergeConflicts(op.acceptedDelta, operationDelta(before, after));
}
function operationDelta(before: ScenesByProject, after: ScenesByProject): SceneAbsorbConflict[] {
  const changes = sceneChanges(before, after);
  const delta: SceneAbsorbConflict[] = [
    ...changes.changed.map(({ target, before: mine, after: theirs }) => ({ bucket: target.bucket, sceneId: target.sceneId, mine, theirs })),
    ...changes.created.map(target => ({ bucket: target.bucket, sceneId: target.sceneId, mine: null, theirs: after[target.bucket].find(scene => scene.id === target.sceneId)! })),
    ...changes.removed.map(target => ({ bucket: target.bucket, sceneId: target.sceneId, mine: before[target.bucket].find(scene => scene.id === target.sceneId)!, theirs: null })),
  ];
  if (!delta.length) for (const bucket of changes.orders) for (const scene of after[bucket] ?? []) {
    delta.push({ bucket, sceneId: scene.id, mine: before[bucket]?.find(item => item.id === scene.id) ?? null, theirs: scene });
  }
  return delta;
}
function joinAcceptedDelta(before: SceneAbsorbConflict[], next: SceneAbsorbConflict[]): SceneAbsorbConflict[] {
  return mergeConflicts(before, next.map(item => {
    const old = before.find(candidate => candidate.bucket === item.bucket && candidate.sceneId === item.sceneId);
    return old ? { ...item, mine: old.mine } : item;
  })).filter(item => item.mine || item.theirs);
}
function replayPreservation(all: ScenesByProject, op: PendingOp): void {
  for (const item of op.preservation ?? []) {
    const list = all[item.bucket] ?? [];
    all[item.bucket] = item.theirs ? list.some(scene => scene.id === item.sceneId)
      ? list.map(scene => scene.id === item.sceneId ? item.theirs! : scene) : [...list, item.theirs]
      : list.filter(scene => scene.id !== item.sceneId);
  }
}

// 표시된 연산이 저장소 내용을 어떻게 바꾸려 했나 — 그 차이를 충돌로. 내용이 같은 씬은 뺀다(같은 사본 탭이 생기지 않게).
function setAsideConflicts(base: ScenesByProject, ops: PendingOp[]): SceneAbsorbConflict[] {
  const theirs: ScenesByProject = { ...base };
  for (const op of ops) {
    if (op.preservation) continue;
    try { op.mutate(theirs, leaseGenerations); }
    catch { /* 재생할 수 없는 연산은 저장 때도 버려진다. */ }
  }
  const legacy = Object.entries(theirs).flatMap(([bucket, after]) => {
    const was = new Map((base[bucket] || []).map(scene => [scene.id, scene]));
    const ids = new Set(after.map(scene => scene.id));
    const changed = after.flatMap((scene): SceneAbsorbConflict[] => {
      const mine = was.get(scene.id);
      return mine && (mine === scene || sameSceneContent(mine, scene)) ? [] : [{ bucket, sceneId: scene.id, mine: mine ?? null, theirs: scene }];
    });
    const removed = [...was.values()].filter(scene => !ids.has(scene.id)).map((scene): SceneAbsorbConflict => ({ bucket, sceneId: scene.id, mine: scene, theirs: null }));
    return [...changed, ...removed];
  });
  return [...legacy, ...ops.flatMap(op => (op.preservation ?? []).map(item => ({
    ...item, mine: base[item.bucket]?.find(scene => scene.id === item.sceneId) ?? null,
  })))];
}

/**
 * 캔버스가 다른 창에 떴다는 것을 안 그 자리에서 부른다. 밀린 연산은 카드 배열을 통째로 재생해 그 창의 편집을 덮으므로, 표시만 남겨 다시는 재생하지 않고
 * 충돌 목록으로 옮겨 '[옛 창]' 사본으로 살린다(docs/CANVAS_SCENE_STORAGE.md). 큐에 밀린 저장이 떠 있음이 끝난 뒤에 출발해도 표시가 막는다.
 * unownedOnly는 씬별 창의 소유권 변경 때만 쓴다. 인자 없는 통째 창 호출은 기존처럼 일반 연산 전부를 비켜 둔다.
 */
export function setAsidePendingWrites(unownedOnly = false): void {
  if (!unownedOnly) {
    const found = pending.filter(op => !op.handover && !op.confirmedOnly && !op.aside);
    if (!found.length) return;
    for (const op of found) op.aside = true;
    rebaseWorking();
    externalSubs.forEach(fn => fn());
    void runStoreTx();
    return;
  }
  let next = { ...confirmed }, allowed = next;
  const found: PendingOp[] = [];
  for (const op of pending) {
    if (op.handed || op.confirmedOnly || (op.aside && !op.preservation)) continue;
    const before = { ...next };
    try {
      const draft = { ...next }; op.mutate(draft, leaseGenerations);
      const actual = allowed === next ? draft : { ...allowed };
      if (allowed !== next) op.mutate(actual, leaseGenerations);
      if (op.aside || (!op.handover && writesPaused()) || !allowedChanges(allowed, actual, op) || (allowed !== next && !sameOpEffect(before, draft, actual))) {
        preserveOp(op, before, draft);
        replayPreservation(draft, op);
        found.push(op);
      } else allowed = actual;
      next = draft;
    } catch { /* 저장 재생에서 판정한다 */ }
  }
  if (!found.length) return;
  rebaseWorking();
  externalSubs.forEach((fn) => fn());
  void runStoreTx();
}

/**
 * 지금 밀린 씬 연산이 확정되면 끝난다 — 화면이 저장 확정보다 먼저 받은 씬(같은 창의 Comfy 결과)을 되돌리기 기록이 기다린다. 옮길 연산은 기다리지 않는다.
 * 일시 실패로 끝내지 않는다: 그 씬은 재시도가 성공해도 화면에 다시 오지 않아, 여기서 끝내면 기록을 남길 기회가 없다.
 */
export function pendingSceneWritesConfirmed(): Promise<boolean> {
  return durableWait(pending.filter((op) => !op.aside));
}

function durableWait(ops: PendingOp[]): Promise<boolean> {
  const waits = ops.map((op) => new Promise<boolean>((resolve) => (op.durable ??= []).push(resolve)));
  return Promise.all(waits).then((all) => all.every(Boolean));
}

// ── IndexedDB 얇은 어댑터 ────────────────────────────────────────────────────
function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      // 배치 변환은 여기서 하지 않는다(부팅이 보통 트랜잭션에서 다시 확인하며 한다) — 저장 칸만 만든다.
      if (!req.result.objectStoreNames.contains(STORE)) req.result.createObjectStore(STORE);
    };
    req.onsuccess = () => {
      const opened = req.result;
      // 더 새 판이 이 DB 를 올리려 한다 — 비켜 준다(안 닫으면 그 창의 열기가 막힌다). 이 창의 저장은 그 뒤로
      // 실패하고, 기존 '저장 안 됨' 경로가 알린다(편집은 화면에 남고 파일로 내려받을 수 있다).
      const drop = () => {
        opened.close();
        if (db === opened) {
          db = null;
          baselineStale = true;
        }
      };
      opened.onversionchange = drop;
      opened.onclose = drop; // 브라우저가 연결을 끊었다(저장소 비우기 등) — 다음 저장 때 다시 연다
      resolve(opened);
    };
    req.onerror = () => reject(req.error);
    req.onblocked = () => reject(new Error("scene store blocked"));
  });
}

/** 저장소 연결이 있는가 — 끊겼으면 다시 연다. false = 지금은 쓸 수 없다. */
async function ensureDb(): Promise<boolean> {
  if (memory || db) return true;
  if (typeof indexedDB === "undefined") return false;
  try {
    db = await openDb();
    baselineStale = true; // 새 연결 — 이 저장소가 내가 알던 그 저장소인지 다시 읽어 확인한다
    return true;
  } catch {
    return false;
  }
}

// 이 저장소가 부팅 때 초기화한 그 배치인가. 아니면(지워졌다 새로 생긴 빈 저장소 등) 쓰지 않는다 — 알아보지 못하는
// 저장소에 씬을 써 넣으면 다음 부팅의 판정(처음 이관인가·사라졌나)이 틀어진다. 저장은 실패로 알려지고('저장 안 됨'),
// 작업은 화면에 남아 파일로 내려받을 수 있다. 새로 고치면 부팅이 그 저장소를 제대로 연다.
function assertKnownLayout(meta: StoreValues): void {
  if (meta[K_LAYOUT] !== 2) throw new Error("scene store was reset");
}

// ── 씬별 키 ─────────────────────────────────────────────────────────────────────
// 씬 하나가 한 키다. 종전에는 씬 묶음 전체가 한 값이라, 편집 한 번마다 전부를 읽고 전부를 다시 썼다(편집의
// 화면 멈춤이 전체 양에 비례 — 15MB 에서 30ms, 44MB 에서 80ms 실측). 이제 바뀐 씬만 쓴다.
//  · ["s", 버킷, 씬 id] → 씬
//  · ["o", 버킷]        → 그 버킷의 씬 id 순서(탭 순서). **이 키가 있으면 버킷이 있다**(빈 배열 = 빈 버킷).
// 키는 JSON 배열 글자라 계정 이름에 어떤 글자가 들어도 서로 겹치지 않고, 낱말로 된 메타 키와 범위가 갈린다.
const orderKey = (bucket: string): string => JSON.stringify(["o", bucket]);
const sceneKey = (bucket: string, id: string): string => JSON.stringify(["s", bucket, id]);
const isSceneKey = (key: string): boolean => key.startsWith('["s",') || key.startsWith('["o",');

interface TxWrite {
  puts: Entries;
  deletes: string[];
}
const NO_WRITE: TxWrite = { puts: [], deletes: [] };

/** 씬별 키들을 버킷 맵으로 조립한다. 순서 키에 없는 씬은 싣지 않는다(순서·씬·버전은 늘 한 트랜잭션에서 쓴다). */
function assembleScenes(entries: Iterable<[string, unknown]>): ScenesByProject {
  const orders = new Map<string, string[]>();
  const scenes = new Map<string, Map<string, Scene>>();
  for (const [key, value] of entries) {
    const [kind, bucket, id] = JSON.parse(key) as [string, string, string | undefined];
    if (kind === "o") orders.set(bucket, value as string[]);
    else if (kind === "s" && id !== undefined) {
      let inBucket = scenes.get(bucket);
      if (!inBucket) scenes.set(bucket, (inBucket = new Map()));
      inBucket.set(id, cleanSceneComfyBindings(value as Scene));
    }
  }
  const all: ScenesByProject = {};
  for (const [bucket, ids] of orders) {
    const inBucket = scenes.get(bucket);
    all[bucket] = ids.flatMap((id) => {
      const scene = inBucket?.get(id);
      return scene ? [scene] : [];
    });
  }
  freezeScenes(all);
  return all;
}

const sameIds = (a: Scene[], b: Scene[]): boolean => a.length === b.length && a.every((scene, i) => scene.id === b[i].id);

/**
 * 기준(base)에서 결과(live)로 가려면 무엇을 써야 하는가 — **객체가 같으면 안 바뀐 것**으로 본다.
 * 연산은 버킷을 새 배열로 갈아 끼우고 안 바뀐 씬은 같은 객체로 두므로(applySceneOp 의 계약), 바뀐 씬만 잡힌다.
 * 내용이 같은 새 객체는 한 번 더 쓰일 뿐 틀리지 않는다. 제자리에서 고친 것은 못 잡는다 — 그래서 개발·시험
 * 빌드에서는 저장소에 든 씬을 얼려 두어(freezeScenes) 그런 연산이 그 자리에서 던지게 한다.
 */
function diffScenes(base: ScenesByProject, live: ScenesByProject): TxWrite {
  const puts: Entries = [];
  const deletes: string[] = [];
  for (const [bucket, after] of Object.entries(live)) {
    const before = base[bucket];
    if (after === before) continue;
    const was = new Map((before || []).map((scene) => [scene.id, scene]));
    const now = new Set<string>();
    for (const scene of after) {
      now.add(scene.id);
      if (was.get(scene.id) !== scene) puts.push([sceneKey(bucket, scene.id), scene]);
    }
    for (const scene of before || []) if (!now.has(scene.id)) deletes.push(sceneKey(bucket, scene.id));
    if (!before || !sameIds(before, after)) puts.push([orderKey(bucket), after.map((scene) => scene.id)]);
  }
  for (const [bucket, before] of Object.entries(base)) {
    if (bucket in live) continue;
    deletes.push(orderKey(bucket));
    for (const scene of before) deletes.push(sceneKey(bucket, scene.id));
  }
  return { puts, deletes };
}

// 개발·시험 빌드에서만: 저장소가 든 씬(버킷 배열과 그 안)을 얼린다. 연산이 순수 계약을 어기고 제자리에서
// 고치면 그 자리에서 던진다 — 제품 빌드에서는 그런 편집이 조용히 저장에서 빠지므로(diffScenes) 시험에서 잡는다.
// 이미 언 것은 건너뛰어, 편집마다 전체를 다시 훑지 않는다.
const FREEZE = import.meta.env.DEV;
function deepFreeze(value: unknown): void {
  if (value === null || typeof value !== "object" || Object.isFrozen(value)) return;
  Object.freeze(value);
  for (const inner of Object.values(value)) deepFreeze(inner);
}
function freezeScenes(all: ScenesByProject): void {
  if (!FREEZE) return;
  for (const list of Object.values(all)) deepFreeze(list);
}

// '확정'이 디스크 기록까지 뜻하게 요청한다(전원이 나가도 남게). 실제로 적용됐는지는 브라우저가 정한다 —
// 적용값을 읽어 두고, strict 가 아니면 그 보장을 말하지 않는다(sceneStoreDurability).
let appliedDurability = "unknown";
function openTx(active: IDBDatabase, mode: IDBTransactionMode): IDBTransaction {
  if (mode !== "readwrite") return active.transaction(STORE, mode);
  let tx: IDBTransaction;
  try {
    tx = active.transaction(STORE, mode, { durability: "strict" });
  } catch {
    tx = active.transaction(STORE, mode); // 이 선택지를 모르는 브라우저
  }
  appliedDurability = (tx as IDBTransaction & { durability?: string }).durability ?? "default";
  return tx;
}
/** 마지막 쓰기 트랜잭션에 실제로 적용된 내구성("strict" 면 디스크 기록까지 기다린다). 메모리 대체는 "unknown". */
export const sceneStoreDurability = (): string => appliedDurability;

/**
 * **한 트랜잭션 안에서** 읽고, 계산하고, 쓴다.
 *
 * 읽기는 두 박자다: 메타 키를 먼저 읽고, `wantScenes(meta)` 가 참일 때만 같은 트랜잭션에서 씬 전체를 읽는다
 * (다른 창이 그사이 썼을 때·부팅·전체 내보내기). 평소 저장은 버전 숫자만 읽고 끝난다.
 *
 * ★읽기와 쓰기를 따로 열면 그 사이에 다른 창이 끼어들어 서로를 덮는다. IndexedDB 는 한 트랜잭션
 *  안에서 get→put 을 허용하므로, 다른 창의 같은 작업은 이 트랜잭션이 끝날 때까지 기다린다.
 * ★`wantScenes`·`decide` 는 **동기**여야 한다. IDB 트랜잭션은 보류 중인 요청이 없는 채로 마이크로태스크를
 *  넘기면 저절로 닫힌다 — 안에서 IDB 가 아닌 Promise 를 기다리면 트랜잭션이 죽는다.
 * ★쓰기는 전부 되거나 전부 안 된다(씬·순서·버전·메타). 실패하면 던지고, 저장소는 그대로다.
 */
async function storeTx(
  metaKeys: string[],
  wantScenes: (meta: StoreValues) => boolean,
  decide: (meta: StoreValues, scenes: ScenesByProject | null) => TxWrite,
  mode: IDBTransactionMode = "readwrite",
  notebook = false,
): Promise<void> {
  const writing = mode === "readwrite";
  const notebookPrefixes = notebook ? [...NOTEBOOK_PREFIXES, ...(writing ? [] : ["ns", "nw"])] : [];
  if (writing && delayWritesForTest) await new Promise((resolve) => setTimeout(resolve, delayWritesForTest));
  if (writing && failWritesForTest) throw new Error("scene store write blocked (test)");
  if (memory) {
    const active = memory;
    const meta: StoreValues = {};
    // 저장소가 돌려주는 값은 호출부 소유다(IDB 는 매번 새 객체를 준다) — 메모리 대체도 같게.
    for (const key of metaKeys) meta[key] = cloneStored(active.get(key));
    const readScenes = wantScenes(meta);
    if (notebook && (writing || readScenes)) for (const [key, value] of active) if (notebookPrefixes.some((kind) => key.startsWith(`["${kind}",`))) meta[key] = cloneStored(value);
    const write = decide(meta, readScenes ? assembleScenes(sceneEntries(active)) : null);
    if (writing && abortWritesForTest) throw new Error("scene store aborted (test)");
    for (const [key, value] of write.puts) active.set(key, cloneStored(value));
    for (const key of write.deletes) active.delete(key);
    return;
  }
  if (!db) throw new Error("scene store not ready");
  const active = db;
  await new Promise<void>((resolve, reject) => {
    const tx = openTx(active, mode);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error || new Error("scene store aborted"));
    const store = tx.objectStore(STORE);
    const meta: StoreValues = {};
    const giveUp = (error: unknown) => {
      try {
        tx.abort();
      } catch {
        // 이미 닫힌 트랜잭션이면 abort 가 던진다 — 원래 오류를 그대로 올린다.
      }
      reject(error);
    };
    const finish = (scenes: ScenesByProject | null) => {
      try {
        const write = decide(meta, scenes);
        for (const [key, value] of write.puts) store.put(value, key);
        for (const key of write.deletes) store.delete(key);
        if (writing && abortWritesForTest) return tx.abort(); // 쓰기를 낸 뒤 중단 — 하나도 남지 않아야 한다
        // 곧바로 확정을 보낸다 — 창이 닫히는 중이어도 이미 보낸 쓰기가 끝날 가능성을 높인다(보장은 아니다).
        (tx as IDBTransaction & { commit?: () => void }).commit?.();
      } catch (error) {
        giveUp(error);
      }
    };
    const afterMeta = () => {
      try {
        const readScenes = wantScenes(meta);
        const prefixes = writing || readScenes ? notebookPrefixes : [];
        if (!readScenes && !prefixes.length) return finish(null);
        // na(허브 전 사본)는 클 수 있다. 씬 조회에 사본/메타 전체를 읽지 않는다.
        const entries: Entries = [];
        let left = prefixes.length + (readScenes ? 2 : 0);
        const done = () => { if (--left === 0) finish(readScenes ? assembleScenes(entries) : null); };
        for (const kind of prefixes) readPrefix(kind, (found) => {
          Object.assign(meta, Object.fromEntries(found));
          done();
        });
        if (readScenes) for (const kind of ["o", "s"]) readPrefix(kind, (found) => {
          entries.push(...found);
          done();
        });
      } catch (error) {
        giveUp(error);
      }
    };
    const readPrefix = (kind: string, done: (entries: Entries) => void) => {
      const prefix = `["${kind}",`;
      const range = IDBKeyRange.bound(prefix, prefix + String.fromCharCode(0xffff));
      const keys = store.getAllKeys(range);
      const values = store.getAll(range);
      values.onsuccess = () => done((keys.result as string[]).map((key, i) => [key, values.result[i]]));
      keys.onerror = values.onerror = () => giveUp(values.error || keys.error);
    };
    let waiting = metaKeys.length;
    if (!waiting) return afterMeta();
    for (const key of metaKeys) {
      const got = store.get(key) as IDBRequest<unknown>;
      got.onsuccess = () => {
        meta[key] = got.result;
        if (--waiting === 0) afterMeta(); // 메타를 전부 읽은 뒤 같은 트랜잭션에서 이어 간다
      };
      got.onerror = () => giveUp(got.error);
    }
  });
}

/** 읽기만 — **한 시점**의 메타와 (원하면) 씬 전체. */
async function readStore(
  metaKeys: string[],
  wantScenes: (meta: StoreValues) => boolean,
  notebook = false,
): Promise<{ meta: StoreValues; scenes: ScenesByProject | null }> {
  let out: { meta: StoreValues; scenes: ScenesByProject | null } = { meta: {}, scenes: null };
  await storeTx(
    metaKeys,
    wantScenes,
    (meta, scenes) => {
      out = { meta, scenes };
      return NO_WRITE;
    },
    "readonly",
    notebook,
  );
  return out;
}

function* sceneEntries(store: Map<string, unknown>): Generator<[string, unknown]> {
  for (const [key, value] of store) if (isSceneKey(key)) yield [key, cloneStored(value)];
}

function cloneStored<T>(value: T): T {
  return value === undefined ? value : structuredClone(value);
}

// ── 저장소 트랜잭션은 전부 한 줄로 ───────────────────────────────────────────────
// flush·흡수·다른 창 재조회·충돌 정리·전체 가져오기가 서로 추월하지 않는다. 늦게 끝난 조회가
// confirmed 를 과거로 되감는 일도 없다(순서대로 적용되고, version 이 같으면 건드리지 않는다).
let txQueue: Promise<unknown> = Promise.resolve();
function enqueueTx<T>(run: () => Promise<T>): Promise<T> {
  const next = txQueue.then(run, run);
  txQueue = next.then(
    () => undefined,
    () => undefined,
  );
  return next;
}

/** 메타는 읽기만 한다. 비교 기준이 낡았으면 큐 밖에서 회복을 기다린 뒤 한 번 더 읽는다. */
export function readSceneStoreMeta(key: string, stillCurrent: () => boolean): Promise<{ ok: true; value: unknown; fresh: boolean } | { ok: false; stale?: true }> {
  const read = (): ReturnType<typeof readSceneStoreMeta> => enqueueTx(async () => {
    if (!ready) { metaReadStale = false; scheduleMetaRecovery(); return { ok: false }; }
    try {
      if (!stillCurrent()) return { ok: false, stale: true };
      if (!(await ensureDb())) { metaReadStale = false; scheduleMetaRecovery(); return { ok: false }; }
      const { meta } = await readStore([K_LAYOUT, K_VERSION, key], () => false);
      if (!stillCurrent()) return { ok: false, stale: true };
      assertKnownLayout(meta);
      const fresh = !baselineStale && ((meta[K_VERSION] as number | undefined) ?? 0) === confirmedVersion;
      if (fresh) { // 호출자는 이 정상 읽기 결과를 받으므로 별도 알림은 필요 없다.
        externalReadFailed = false;
        resetMetaRecovery();
      }
      return { ok: true, value: meta[key], fresh };
    } catch { metaReadStale = false; scheduleMetaRecovery(); return { ok: false }; }
  });
  return read().then(async (result) => {
    // 큐 밖에서만 기다리며, 두 번째 읽기는 다시 회복하지 않아 반복을 막는다.
    // 회복은 다른 창 알림과 같이 pending도 확정해 추가 읽기를 부를 수 있지만 다음 읽기는 fresh라 멈춘다.
    if (result.ok && !result.fresh && await refreshFromStore()) result = await read();
    if (result.ok && !result.fresh && staleSubs.size) {
      scheduleMetaRecovery();
      metaReadStale = true; // 바깥 재조회 알림을 기다리되, 알림이 없으면 타이머로 확인한다.
    }
    return result;
  });
}

interface TxStepResult {
  unloadRecovery?: boolean;
  /** 씬 내용을 바꿨는가. */
  changed: boolean;
  /** 같은 트랜잭션에 함께 쓸 다른 키(기준·충돌 등). */
  entries: Entries;
  deletes?: string[];
  /** 씬은 그대로여도 화면에 알려야 하는가(충돌 목록만 바뀐 경우). */
  notify?: boolean;
}
type TxStep = (live: ScenesByProject, current: StoreValues) => TxStepResult;

/**
 * 저장소 트랜잭션 한 번: 최신을 읽고 → pending 을 재생하고 → (있으면) step 을 적용하고 → 쓴다.
 * step 은 트랜잭션 안에서 **한 번만** 실행된다(재생되지 않는다) — 흡수·충돌 정리·가져오기처럼
 * 저장소의 다른 키를 읽어야만 계산할 수 있는 일에 쓴다. step 앞에 pending 을 먼저 재생하므로,
 * 아직 확정 안 된 내 편집을 흡수가 추월하지 않는다.
 * @returns 트랜잭션이 끝났는가
 */
function runStoreTx(extraReads: string[] = [], step?: TxStep, after?: () => void, fromHub = false, onStart?: () => void, forceNotebook = false): Promise<boolean> {
  return enqueueTx(async () => {
    onStart?.();
    txStartsForTest += 1;
    const notebook = forceNotebook || fromHub || hubHasFeature("scene_writer_confirm_v1");
    const stepIntent = notebook ? newSceneIntentId() : "";
    if (!ready) return false;
    const batch = pending.slice(); // ★묶음 고정 — 끝난 뒤 이 묶음만 뺀다(도중에 들어온 연산은 남긴다)
    for (const op of batch) op.flying = true;
    // ★기준(base)과 작업본(live)을 나눈다. 재생은 live 에만 하고, confirmed 는 **트랜잭션이 끝난 뒤에만** 간다 —
    //  실패한 트랜잭션의 결과가 확정본으로 읽히면 미러·복구가 저장되지 않은 편집을 확정으로 믿는다(Codex 설계 검토).
    let live: ScenesByProject = {};
    let liveVersion = 0;
    let external = false;
    let wrote = false;
    let stepOut: TxStepResult = { changed: false, entries: [] };
    let sceneWrites = 0; // 씬 본문·순서 키·빈 버킷의 넣기+지우기 수(메타 제외) — 바깥 알림을 씬이 실제로 달라진 확정에만
    let sceneBodyOnly = false; // 씬 쓰기가 본문 넣기 하나 이상뿐(지우기·순서 키 없음 — 옛 버킷 이관이면 거짓)
    let moved: PendingOp[] = []; // 이번 트랜잭션에서 충돌로 옮긴 연산 — 표시는 재생을 정한 뒤에 붙을 수 있어 따로 본다
    let movedConflicts: SceneAbsorbConflict[] = [];
    let storedConflicts: SceneAbsorbConflict[] = [];
    let notebookMeta: StoreValues | null = null;
    let shapeRefusals: SceneShapeRefusal[] = []; // 재생에서 모양 지킴이가 버린 연산 — 확정에 성공한 뒤에만 알린다(실패하면 재시도가 다시 판정)
    let stepBlocked = false;
    try {
      if (!(await ensureDb())) throw new Error("scene store not open");
      await storeTx(
        [...new Set([K_VERSION, K_LAYOUT, K_CONFLICTS, ...extraReads])],
        // 버전이 내가 아는 것과 다르면 다른 창이 썼다 — 그때만 씬 전체를 읽는다. 같으면 메모리의 확정본이 곧
        // 저장소 내용이라 다시 읽을 필요가 없다(평소 저장이 전체 크기에 매이지 않는 까닭). 연결이 끊겼다 이어진
        // 뒤에는 버전이 같아 보여도 읽는다(baselineStale).
        (meta) => baselineStale || ((meta[K_VERSION] as number | undefined) ?? 0) !== confirmedVersion,
        (meta, scenes) => {
          assertKnownLayout(meta);
          // 허브 조건부 쓰기가 큐/IDB 읽기를 기다린 동안 들어온 편집도 조건 판정 앞에 둔다.
          // 특히 첫 합류의 보관본에서 이 편집이 빠지면 안 된다.
          if (fromHub) for (const op of pending) if (!batch.includes(op)) {
            op.flying = true;
            batch.push(op);
          }
          liveVersion = (meta[K_VERSION] as number | undefined) ?? 0;
          external = scenes !== null;
          const base = scenes ?? confirmed;
          const oldNotebook = Object.fromEntries(Object.entries(meta).filter(([key]) => isNotebookMeta(key)));
          live = { ...base };
          moved = batch.filter((op) => op.aside && !op.handed);
          movedConflicts = moved.length ? setAsideConflicts(base, moved) : [];
          // step 앞에서 메타에 더한다 — step 이 충돌을 쓰면(흡수·정리) 이 값 위에서 쓴다. 같은 씬의 옛 충돌을 덮지 않게 뒤에 붙인다.
          storedConflicts = [...((meta[K_CONFLICTS] as SceneAbsorbConflict[] | undefined) ?? []), ...movedConflicts];
          if (moved.length) meta[K_CONFLICTS] = storedConflicts;
          shapeRefusals = [];
          let intended: ScenesByProject | null = null;
          for (const op of batch) {
            if (op.handed) continue;
            if (op.aside) {
              intended ??= { ...live };
              replayPreservation(intended, op);
              continue;
            }
            const before = { ...live }, beforeIntended = intended ? { ...intended } : before;
            try {
              if (intended) op.mutate(intended, leaseGenerations);
              op.mutate(live, leaseGenerations);
              if (!allowedChanges(before, live, op) || (intended && !sameOpEffect(beforeIntended, intended, live))) {
                preserveOp(op, beforeIntended, intended ?? live);
                if (!op.confirmedOnly) intended ??= { ...live };
                if (intended && !op.confirmedOnly) replayPreservation(intended, op);
                restoreBuckets(live, before);
                if (op.confirmedOnly) op.deferred = true;
                else {
                  moved.push(op);
                  movedConflicts.push(...(op.preservation ?? []));
                  storedConflicts.push(...(op.preservation ?? []));
                  meta[K_CONFLICTS] = storedConflicts;
                }
                if (op.confirmedOnly && intended) restoreBuckets(intended, beforeIntended);
                continue;
              }
              op.deferred = false;
              const shape = shapeRegression(before, live);
              if (shape) {
                // 접수 때는 통과했지만(이미 깨진 씬) 다른 창이 그사이 고친 최신본 위에서 틀린 항목을 늘린다 — 되돌리고 버린다(모양 지킴이)
                restoreBuckets(live, before);
                op.poisoned = true;
                shapeRefusals.push(shape); // 알림은 확정 뒤 — 같은 확정의 '저장 다시 정상' 알림에 덮이지 않게(Codex 리뷰 P2)
                continue;
              }
              if (notebook) recordNotebookChanges(before, live, meta, op.intentId);
            } catch (error) {
              restoreBuckets(live, before);
              if (intended) restoreBuckets(intended, beforeIntended);
              // 화면(working)에서는 됐는데 저장소 내용 위에서는 던진 연산 — 다시 해도 같으므로 버린다.
              // 조용히 버리지 않는다: 그 연산을 기다리던 쪽은 실패를 받고, 콘솔에 남긴다.
              op.poisoned = true;
              console.error("[sceneStore] 재생할 수 없는 연산을 버립니다", error);
            }
          }
          const beforeStep = { ...live };
          const beforeStepMeta = { ...meta };
          stepOut = step ? step(live, meta) : stepOut;
          if (step && !allowedChanges(beforeStep, live, undefined, true, stepOut.unloadRecovery)) {
            restoreBuckets(live, beforeStep);
            for (const key of Object.keys(meta)) delete meta[key];
            Object.assign(meta, beforeStepMeta);
            stepOut = { changed: false, entries: [] };
            stepBlocked = true;
          }
          if (notebook && !fromHub) recordNotebookChanges(beforeStep, live, meta, stepIntent);
          if (notebook) {
            notebookMeta = { ...confirmedNotebookMeta };
            for (const name of Object.keys(notebookMeta)) if (isNotebookMeta(name) || extraReads.includes(name)) delete notebookMeta[name];
            for (const [name, value] of Object.entries(meta)) if (isNotebookMeta(name) || /^\["n[sw]",/.test(name)) notebookMeta[name] = value;
          }
          const notebookPuts = Object.entries(meta).filter(([key, value]) => isNotebookMeta(key) && JSON.stringify(oldNotebook[key]) !== JSON.stringify(value));
          const notebookDeletes = Object.keys(oldNotebook).filter((key) => !(key in meta));
          freezeScenes(live);
          wrote = batch.length > 0 || stepOut.changed;
          const write = diffScenes(base, live);
          sceneWrites = write.puts.length + write.deletes.length;
          sceneBodyOnly = write.deletes.length === 0 && write.puts.length > 0 && write.puts.every(([key]) => key.startsWith('["s",'));
          const touched = write.puts.length + write.deletes.length + notebookPuts.length + notebookDeletes.length +
            (fromHub ? stepOut.entries.length + (stepOut.deletes?.length ?? 0) : 0) > 0;
          if (touched) liveVersion += 1; // 씬/공책 상태가 실제로 바뀌었을 때만
          if (wrote) lastWriteForTest = { puts: write.puts.map(([key]) => key), deletes: write.deletes };
          return {
            puts: [
              ...write.puts,
              ...notebookPuts,
              ...(touched ? ([[K_VERSION, liveVersion]] as Entries) : []),
              ...stepOut.entries,
              ...(movedConflicts.length && !stepOut.entries.some(([key]) => key === K_CONFLICTS) ? ([[K_CONFLICTS, storedConflicts]] as Entries) : []),
            ],
            deletes: [...write.deletes, ...notebookDeletes, ...(stepOut.deletes ?? [])],
          };
        },
        "readwrite",
        notebook,
      );
    } catch {
      // 확정 실패 — pending 은 그대로 둔다(다음 쓰기·타이머가 다시 시도). 기다리던 쪽에는 '지금은 안 됐다'.
      // confirmed 는 건드리지 않았다(위에서 live 에만 재생했다).
      for (const op of batch) {
        op.flying = false; // 쓰이지 않았다 — 다음 입력을 다시 합칠 수 있다
        op.poisoned = false; // 이번 재생의 판정은 버린다 — 다음 시도가 그때의 내용으로 다시 본다
        if (!op.aside) op.waiters.splice(0).forEach((fn) => fn(false)); // 표시된 연산은 충돌로 옮겨 저장된 뒤에 답한다
      }
      compactPending();
      if (batch.some(op => op.aside)) { rebaseWorking(); externalSubs.forEach(fn => fn()); }
      flushListener?.(false);
      scheduleRetry();
      return false;
    }
    const hadConfirmedOnly = batch.some((op) => op.confirmedOnly);
    confirmed = live;
    if (notebookMeta) confirmedNotebookMeta = notebookMeta;
    confirmedVersion = liveVersion;
    baselineStale = false;
    pending = pending.filter((op) => !batch.includes(op) || op.deferred);
    retryDelayMs = RETRY_MIN_MS;
    if (retryTimer !== undefined) {
      clearTimeout(retryTimer);
      retryTimer = undefined;
    }
    if (movedConflicts.length) conflictList = storedConflicts;
    const nextConflicts = stepOut.entries.find(([key]) => key === K_CONFLICTS);
    if (nextConflicts) conflictList = nextConflicts[1] as SceneAbsorbConflict[];
    for (const op of moved) op.poisoned = true; // 기다리던 쪽에는 '저장되지 않았다' — 재생을 정한 뒤 표시가 붙은 연산은 저장됐다
    if (!stepBlocked) after?.();
    // working = confirmed + 남은 pending. 내 묶음만 확정됐고 바깥 변화가 없으면 내용이 같아 다시 계산할
    // 필요가 없다(종전 working = 옛 confirmed + 묶음 + 나머지). 바깥 변화·step·확정 전용 연산이 있었으면
    // 다시 계산하고 화면에 알린다. 버린 연산이 있을 때도 — 화면 값에는 그 연산이 남아 있어서, 그대로 두면
    // 저장소에 없는 편집을 화면이 계속 보여 준다. 표시된 연산은 표시할 때 화면 값에서 빠졌으니 저장됐으면 다시 넣는다.
    const dropped = batch.some((op) => op.poisoned || op.aside || op.handover);
    if (external || stepOut.changed || hadConfirmedOnly || dropped) {
      rebaseWorking();
      // 화면에 알리는 것은 씬이 실제로 달라졌을 때다 — 공책 진행 기록·기준만 쓴 확정(카메라만 옮긴 뒤의 동기화)마다
      //  앱이 씬 목록을 통째로 다시 받아 비교·다시 그렸다(2026-11-10 실측). 충돌 목록처럼 씬 밖 변화는 step 이 notify 를 낸다.
      if (external || hadConfirmedOnly || dropped || sceneWrites > 0 || stepOut.notify) externalSubs.forEach((fn) => fn());
    } else if (stepOut.notify) {
      externalSubs.forEach((fn) => fn());
    }
    for (const op of batch) [...op.waiters.splice(0), ...(!op.deferred ? op.durable?.splice(0) ?? [] : [])].forEach((fn) => fn(!op.poisoned && !op.deferred));
    if (wrote || stepOut.notify) {
      // 공책 내부 정리만 한 확정 — 공책 트랜잭션이 기준·영수증(b·d·r·ob·nj, 공책 메타)과 진행 기록(ns·nw)만 바꿨고, 함께 확정한 로컬 연산·
      //  다른 창 확정 읽기·씬/순서/버킷 쓰기·충돌·화면 알림이 없다. 저장 성공은 지금처럼 알리되 표시를 실어, 백업이 다음 공책 동기화를
      //  다시 예약하지 않게 한다(진행 기록을 쓸 때마다 2초 뒤 동기화가 또 돌아, 2,000장에서 기록 하나에 2~3바퀴 — 2026-11-11 프로파일).
      const progressOnly = (key: string) => /^\["n[sw]",/.test(key);
      const notebookMetaOnly = fromHub && batch.length === 0 && !external && sceneWrites === 0 && !stepOut.notify && movedConflicts.length === 0
        && stepOut.entries.every(([key]) => progressOnly(key)) && (stepOut.deletes ?? []).every(progressOnly);
      // 이 창의 카메라만 바꾼 확정(E4) — 카메라 전용 슬롯 연산만이고(넘김·인계·확정 전용·버림 없음) 다른 창 확정을 읽지 않았고
      //  step·충돌 없이 씬 본문만 썼다. 백업은 공책 동기화를, 카드 연결은 훑기를 새로 예약하지 않는다. 실패한 시도는 위에서 이미 돌아갔다.
      const cameraOnly = !fromHub && batch.length > 0 && batch.every((op) => op.slot?.startsWith(CAMERA_SLOT_PREFIX) && !op.handed)
        && !external && !hadConfirmedOnly && !dropped && movedConflicts.length === 0
        && !stepOut.changed && !stepOut.notify && stepOut.entries.length === 0 && !stepOut.deletes?.length && sceneBodyOnly;
      if (wrote) flushListener?.(true, { notebookMetaOnly, cameraOnly });
      announceWrite();
    }
    for (const refusal of shapeRefusals) shapeListener?.(refusal);
    if (pending.some(op => op.deferred)) scheduleRetry();
    else if (pending.length) scheduleFlush(); // 도중에 들어온 연산
    clearExternalReadFailed();
    return !stepBlocked && !batch.some(op => op.deferred);
  });
}

/**
 * 실패한 저장이 되돌려 놓은 대기열을 줄인다 — 저장으로 떠난 사이(flying) 들어온 입력은 그 연산에 합쳐지지 못해 새 연산이 됐다.
 * 저장소가 오래 막혀 '실패하는 저장 도중 새 입력'이 되풀이되면 그 연산들이 쌓여 대기 상한(PENDING_MAX)에 닿는다. 실패가 확정돼
 * 떠남 표시가 풀린 지금, **이웃한** 같은 family(같은 대상의 같은 종류 입력 — 같은 씬의 내용·카메라 패치)끼리만 원래 순서대로 합친다:
 * 뒤 입력을 앞 연산에 absorb 하면 차례로 재생한 것과 같다(SceneOpMerge 의 계약). slot 이 다르면(내용 + 카메라) 카메라가 아닌 쪽 slot 을
 * 따른다 — 내용이 섞인 확정은 '카메라만'이 아니다. 확정 전용·인계·넘김·비켜 둔 연산과 임대 세대가 다른 연산, 다른 대상은 건너지 않는다
 * (그 사이의 순서를 바꾸지 않는다). 기다리던 쪽(waiters·durable)은 합쳐진 연산을 따라간다.
 */
function compactPending(): void {
  const plain = (op: PendingOp) => !!op.absorb && !!op.peek && !!op.family && !op.flying && !op.aside && !op.handed && !op.handover && !op.confirmedOnly;
  const out: PendingOp[] = [];
  for (const op of pending) {
    const host = out[out.length - 1];
    if (host && plain(host) && plain(op) && host.family === op.family && host.leaseGenerations === op.leaseGenerations
      && JSON.stringify(host.ownership) === JSON.stringify(op.ownership)) {
      host.absorb!(op.peek!());
      host.acceptedDelta = joinAcceptedDelta(host.acceptedDelta, op.acceptedDelta);
      if (host.slot !== op.slot && host.slot?.startsWith(CAMERA_SLOT_PREFIX)) host.slot = op.slot;
      host.waiters.push(...op.waiters.splice(0));
      if (op.durable?.length) (host.durable ??= []).push(...op.durable.splice(0));
    } else out.push(op);
  }
  pending = out;
}

function rebaseWorking(): void {
  const next: ScenesByProject = { ...confirmed };
  for (const op of pending) {
    if (op.confirmedOnly || op.aside) continue; // 표시된 연산이 화면 값에 남으면 그 위의 다음 저장이 숨은 옛 편집을 되살린다
    try {
      replayOwned(next, op);
    } catch {
      op.poisoned = true;
    }
  }
  freezeScenes(next);
  working = next;
}

/** 공책 저장 연산의 내부 관문. 네트워크/await 없는 계산만 받는다. paused 중에도 실행한다.
 * 값은 oncomplete 뒤에만 돌려준다. 실패한 조건부 쓰기를 성공으로 보고 판을 앞당기면 안 된다. */
export async function sceneNotebookTransaction<T>(
  keys: string[],
  decide: (all: ScenesByProject, meta: Record<string, unknown>) => { value: T; changed: boolean; notify?: boolean },
  stillCurrent: () => boolean = () => true,
): Promise<{ ok: true; value: T } | { ok: false }> {
  let value: T;
  let applied = false;
  const ok = await runStoreTx(keys, (all, meta) => {
    if (!stillCurrent()) return { changed: false, entries: [] };
    const before = { ...meta };
    const draft = { ...all }, draftMeta = { ...meta };
    let result: { value: T; changed: boolean; notify?: boolean };
    try { result = decide(draft, draftMeta); }
    catch { return { changed: false, entries: [] }; } // 허브 조건 실패로 같은 묶음의 사용자 편집을 실패시키지 않는다.
    // 동일 본문은 전체 실행 기록까지 비교해 기존 객체를 유지한다. 정상 확인 동기화는 창 회수가 필요 없다.
    for (const [bucket, scenes] of Object.entries(draft)) {
      const old = all[bucket];
      if (!old || old === scenes) continue;
      const byId = new Map(old.map(scene => [scene.id, scene]));
      const stable = scenes.map(scene => {
        const before = byId.get(scene.id);
        return before && JSON.stringify(before) === JSON.stringify(scene) ? before : scene;
      });
      draft[bucket] = stable.length === old.length && stable.every((scene, i) => scene === old[i]) ? old : stable;
    }
    if (!allowedChanges(all, draft, undefined, true)) { notebookOwnershipBlocked = true; return { changed: false, entries: [] }; }
    for (const name of Object.keys(all)) if (!(name in draft)) delete all[name];
    Object.assign(all, draft);
    for (const name of Object.keys(meta)) if (!(name in draftMeta)) delete meta[name];
    Object.assign(meta, draftMeta);
    applied = true;
    value = cloneStored(result.value);
    return {
      changed: result.changed,
      ...(result.notify ? { notify: true } : {}), // 씬 차이 없이 화면이 알아야 하는 변화(첫 합류의 충돌 목록 등)
      entries: Object.entries(meta).filter(([key, item]) => !isNotebookMeta(key) && before[key] !== item),
      deletes: Object.keys(before).filter((key) => !isNotebookMeta(key) && !(key in meta)),
    };
  }, undefined, true);
  return ok && applied ? { ok: true, value: value! } : { ok: false };
}

// ── flush 예약·재시도 ────────────────────────────────────────────────────────────
let flushScheduled = false;
function scheduleFlush(): void {
  if (flushScheduled) return;
  flushScheduled = true;
  // 같은 틱에 들어온 연산(밀린 입력 확정 → 이어지는 패치)을 한 트랜잭션으로 묶는다.
  // (queueMicrotask 가 아니라 Promise 인 까닭: 가짜 타이머가 queueMicrotask 까지 붙잡는 시험 환경에서
  //  저장이 영영 출발하지 않았다.)
  void Promise.resolve().then(() => {
    flushScheduled = false;
    if (pending.length) queuePlainFlush();
  });
}

// 자동 일반 저장의 대기 예약만 합친다. 실행 시작 때 표시를 내려, 도중의 입력은 다음 저장을 예약할 수 있게 한다.
let plainFlushWaiting = false;
let txStartsForTest = 0;
/** 시험 전용 — runStoreTx 실행 시작 수(IDB 트랜잭션 수가 아님)·대기 연산 수. */
export const sceneStoreLoadForTest = (): { txStarts: number; pending: number } => ({ txStarts: txStartsForTest, pending: pending.length });
function queuePlainFlush(): void {
  if (plainFlushWaiting) return;
  plainFlushWaiting = true;
  void runStoreTx(undefined, undefined, undefined, false, () => { plainFlushWaiting = false; });
}

const RETRY_MIN_MS = 2_000;
const RETRY_MAX_MS = 60_000;
let retryDelayMs = RETRY_MIN_MS;
let retryTimer: ReturnType<typeof setTimeout> | undefined;
function scheduleRetry(): void {
  if (retryTimer !== undefined) return;
  retryTimer = setTimeout(() => {
    retryTimer = undefined;
    if (pending.length) queuePlainFlush();
  }, retryDelayMs);
  retryDelayMs = Math.min(retryDelayMs * 2, RETRY_MAX_MS); // 간격을 늘린다 — 막힌 저장소를 두드리지 않는다
}

/** 확정 성공 통지에 싣는 표시 — notebookMetaOnly = 공책 내부 정리만 한 확정 · cameraOnly = 이 창의 카메라만 바꾼 확정(runStoreTx 참고). */
export interface SceneFlushInfo { notebookMetaOnly: boolean; cameraOnly: boolean }
/** 카메라 전용 merge 슬롯의 머리 — scenes.updateSceneCamera 만 쓴다. 이 슬롯 연산만 든 확정을 '카메라만'으로 가린다(E4). */
export const CAMERA_SLOT_PREFIX = "camera\u0000";
let flushListener: ((ok: boolean, info?: SceneFlushInfo) => void) | null = null;
/** flush 결과(확정 성공/실패)를 듣는다 — 데이터 계층이 '저장 실패' 알림과 DB 미러 통지에 쓴다. */
export function setSceneFlushListener(fn: ((ok: boolean, info?: SceneFlushInfo) => void) | null): void {
  flushListener = fn;
}

// ── 쓰기(동기 얼굴) ──────────────────────────────────────────────────────────────
export interface SceneMutation<T> {
  /** false 면 아무것도 바꾸지 않는다 — 빈 버킷을 만들거나 헛쓰기를 하지 않기 위해서. */
  write: boolean;
  value: T;
}

// 저장소가 오래 막히면 연산이 쌓인다(연산마다 그때의 입력 — 카드 배열 한 벌 — 을 들고 있다).
//  · 같은 대상을 잇달아 고치는 연산은 **하나로 합친다**(merge). 한 씬을 계속 고치는 흔한 경우에는 밀린
//    연산이 하나뿐이라 쌓이지 않는다. 합친 결과는 차례로 재생한 것과 같다.
//  · 그래도 상한에 닿으면 **새 연산을 받지 않는다**(반환 ok:false — 호출부가 알린다).
//  ★쌓인 연산을 '지금 내 버킷 통째'로 바꿔 줄이지 않는다. 그렇게 뭉친 연산은 재생될 때 저장소의 그 버킷을
//    내 옛 사본으로 갈아 끼워, 그사이 다른 창이 확정한 변경을 흔적 없이 지운다(Codex 코드 리뷰 P1).
const PENDING_MAX = 200;

/** 바로 앞의 같은 연산에 합칠 수 있는 연산. replay(join(a, b)) 는 replay(a) 뒤 replay(b) 와 같아야 한다. */
export interface SceneOpMerge<P> {
  /** 같은 대상·같은 종류를 가리키는 이름(예: 어느 버킷의 어느 씬 갱신). */
  slot: string;
  /** slot 이 달라도 같은 replay·join 으로 입력을 합칠 수 있는 묶음(예: 같은 씬의 내용 패치와 카메라 패치). 실패한 저장 뒤 대기열을 줄일 때만 쓴다. */
  family?: string;
  patch: P;
  join: (previous: P, next: P) => P;
  /** 합친 입력으로 저장소 내용을 고친다 — mutate 와 같은 일을, 주어진 입력으로. */
  replay: (all: ScenesByProject, patch: P) => void;
}

// ── 씬 모양 지킴이(2026-11-12) ────────────────────────────────────────────────────
// 11-10 한 씬이 (카드, 연결선, 묶음) → (카드, 카드, 연결선)으로 한 칸씩 밀려 저장돼 연결선을 잃었는데 쓴 코드는 못 찾았다.
// 원인을 몰라도 같은 손상이 저장본에 닿지 않게 — 이미 있던 씬의 '모양이 틀린 항목'을 늘리는 쓰기는 접수하지 않고(applySceneOp),
// 재생 때 늘면 그 연산을 버린다(runStoreTx). 새 씬(가져오기·백업 복구)과 이미 깨진 만큼은 막지 않는다.
// 기록: docs/status/캔버스_저장입구모양검사_2026-11-12.md
export interface SceneShapeRefusal { sceneId: string; name: string; before: number; after: number }
const isText = (value: unknown): boolean => typeof value === "string";
function wrongItems(list: unknown, fits: (item: Record<string, unknown>) => boolean, optional = false): number {
  if (!Array.isArray(list)) return list === undefined && optional ? 0 : 1;
  let wrong = 0;
  for (const item of list) if (!item || typeof item !== "object" || !fits(item as Record<string, unknown>)) wrong += 1;
  return wrong;
}
const wrongShape = (scene: Scene): number =>
  wrongItems(scene.cards, (card) => isText(card.id) && isText(card.kind)) +
  wrongItems(scene.edges, (edge) => isText(edge.from) && isText(edge.to)) +
  wrongItems(scene.groups, (group) => isText(group.id) && Array.isArray(group.cardIds), true);
/** after 가 before 보다 틀린 항목을 늘린 첫 씬(이미 있던 씬만). 검사가 넘어지면 null — 저장이 통째로 멈추는 쪽이 더 나쁘다. */
function shapeRegression(before: ScenesByProject, after: ScenesByProject): SceneShapeRefusal | null {
  try {
    for (const bucket of Object.keys(after)) {
      const next = after[bucket];
      const prev = before[bucket];
      if (next === prev || !Array.isArray(next) || !Array.isArray(prev)) continue;
      const old = new Map(prev.map((scene) => [scene?.id, scene] as const));
      for (const scene of next) {
        const was = scene && old.get(scene.id);
        // 세 배열이 그대로면 수도 같다 — 이름·카메라만 바꾼 쓰기는 세지 않는다(제품 빌드는 씬을 얼리지 않아 객체별 캐시는 낡을 수 있다)
        if (!was || was === scene || (was.cards === scene.cards && was.edges === scene.edges && was.groups === scene.groups)) continue;
        const from = wrongShape(was);
        const to = wrongShape(scene);
        if (to > from) return { sceneId: scene.id, name: was.name, before: from, after: to }; // 이름은 저장본 쪽 — 들어온 값은 믿을 수 없다
      }
    }
  } catch {
    return null;
  }
  return null;
}
/** 재생 중 연산 하나가 바꾼 버킷을 그 앞으로 되돌린다(모양 지킴이가 버린 연산). */
function restoreBuckets(all: ScenesByProject, before: ScenesByProject): void {
  for (const key of Object.keys(all)) if (!(key in before)) delete all[key];
  Object.assign(all, before);
}
let shapeListener: ((refusal: SceneShapeRefusal) => void) | null = null;
/** 모양 지킴이가 쓰기를 거절했을 때 — 데이터 계층(scenes)이 기록·알림에 쓴다. 접수 거절은 그 쓰기를 부른 틱 안에서 부른다. */
export function setSceneShapeListener(fn: ((refusal: SceneShapeRefusal) => void) | null): void {
  shapeListener = fn;
}

let captureStack: PendingOp[][] = [];
let captureFailed: boolean[] = [];

/**
 * 연산 하나를 적용한다. **동기**로 working 에 반영하고 값을 돌려준다(확정은 뒤따른다).
 *
 * ★mutate 는 **순수**해야 한다 — 저장소 내용 위에서 다시 실행된다(재생). id·시각·계정·입력은 밖에서
 *  만들어 클로저로 넣고, 안에서 바깥 상태를 읽거나 바꾸지 않는다. 버킷은 새 배열로 **갈아 끼운다**
 *  (`all[key] = next`) — 들어 있는 배열·씬 객체를 제자리에서 고치지 않는다.
 */
export function applySceneOp<T, P = never>(
  mutate: (all: ScenesByProject, generations: Readonly<Record<string, string | null>>) => SceneMutation<T>,
  options: { confirmedOnly?: boolean; merge?: SceneOpMerge<P>; handover?: boolean } = {},
): { ok: boolean; value: T; paused?: boolean; shape?: boolean } {
  ensureMemoryStoreOutsideBrowser();
  const { merge } = options;
  const last = pending[pending.length - 1];
  // 바로 앞 연산이 같은 대상이고 아직 저장으로 떠나지 않았으면 거기에 합친다.
  let host = merge && last?.absorb && last.slot === merge.slot && !last.flying && !last.aside && !last.handover === !options.handover && !options.confirmedOnly
    && last.leaseGenerations === leaseGenerations ? last : null;
  const paused = !options.handover && writesPaused(); // 닫히는 창이 넘긴 변경(handover)만 받는다 — 이미 출발한 응답도 여기서 막힌다
  // 저장소 연결이 잠깐 끊긴 것(다시 열 수 있다)은 거절 사유가 아니다 — 연산은 받아 두고 저장이 다시 시도한다.
  const refused = !ready || paused || (!host && pending.length >= PENDING_MAX);
  if (refused) {
    captureFailed = captureFailed.map(() => true);
    if (ready && !paused) flushListener?.(false); // 상한 — '저장 안 됨'을 다시 알린다(조용히 버리지 않는다)
    return { ok: false, paused, value: mutate({ ...working }, leaseGenerations).value };
  }
  const draft: ScenesByProject = { ...working };
  const outcome = mutate(draft, leaseGenerations);
  const touches = sceneChanges(working, draft);
  const ownership = Object.fromEntries(changedTargets(touches).map(target => [sceneTargetKey(target), ownershipStamp(target)]));
  if (outcome.write && !ownershipGate(touches, !!options.handover)) {
    captureFailed = captureFailed.map(() => true);
    return { ok: false, paused: true, value: outcome.value };
  }
  if (host && JSON.stringify(host.ownership) !== JSON.stringify(ownership)) host = null;
  if (outcome.write && [...new Set([...Object.keys(working), ...Object.keys(draft)])].some((bucket) =>
    notebookWriteHolds.has(bucket.split("::")[0]) && draft[bucket] !== working[bucket])) {
    captureFailed = captureFailed.map(() => true);
    return { ok: false, paused: true, value: outcome.value };
  }
  if (!outcome.write) return { ok: true, value: outcome.value };
  const shape = shapeRegression(working, draft);
  if (shape) {
    // 접수하지 않는다 — working·pending·합칠 앞 연산 모두 그대로(모양 지킴이)
    captureFailed = captureFailed.map(() => true);
    shapeListener?.(shape);
    return { ok: false, value: outcome.value, shape: true };
  }
  const acceptedDelta = options.confirmedOnly ? [] : operationDelta(working, draft);
  if (!options.confirmedOnly) {
    freezeScenes(draft);
    working = draft;
  }
  let op: PendingOp;
  if (host && merge) {
    host.absorb?.(merge.patch);
    host.acceptedDelta = joinAcceptedDelta(host.acceptedDelta, acceptedDelta);
    op = host;
  } else if (merge) {
    let patch = merge.patch;
    op = {
      intentId: newSceneIntentId(),
      ownership, touches: changedTargets(touches), acceptedDelta,
      leaseGenerations,
      confirmedOnly: Boolean(options.confirmedOnly),
      handover: options.handover,
      waiters: [],
      mutate: (all) => merge.replay(all, patch),
      slot: merge.slot,
      family: merge.family,
      peek: () => patch,
      absorb: (next) => {
        patch = merge.join(patch, next as P);
      },
    };
    pending.push(op);
  } else {
    op = {
      intentId: newSceneIntentId(),
      ownership, touches: changedTargets(touches), acceptedDelta,
      leaseGenerations,
      confirmedOnly: Boolean(options.confirmedOnly),
      handover: options.handover,
      waiters: [],
      mutate: (all, generations) => {
        mutate(all, generations);
      },
    };
    pending.push(op);
  }
  for (const captured of captureStack) captured.push(op); // 겹쳐 잡는 바깥 쪽도 이 연산을 기다린다
  scheduleFlush();
  return { ok: true, value: outcome.value };
}

/**
 * `run` 안에서 접수된 연산들이 **저장소에 확정됐는지**를 알려 주는 Promise 를 함께 돌려준다.
 * 내구성이 필요한 흐름(생성 제출 전 표식·백업 복구 보고·판정 기억)만 쓴다 — 전역 '큐가 비었나'가 아니라
 * **그 작업의 연산**만 본다(계속 편집해 큐가 안 비어도 기다림이 끝난다).
 * false = 이번 시도에 확정되지 못했다(연산은 pending 에 남아 다시 시도된다).
 * settled 는 재시도까지 기다린다 — 실제로 저장되면 true, 버려지거나 넘겨지면 false. 되돌리기 보존이 쓴다(그 씬은 재시도가 성공해도 화면에 다시 오지 않는다).
 */
export function captureSceneOps<T>(run: () => T): { value: T; confirmed: Promise<boolean>; settled: Promise<boolean> } {
  captureStack.push([]);
  captureFailed.push(false);
  let value: T;
  let ops: PendingOp[];
  let failed: boolean;
  try {
    value = run();
  } finally {
    ops = captureStack.pop() ?? [];
    failed = captureFailed.pop() ?? false;
  }
  if (failed) return { value, confirmed: Promise.resolve(false), settled: Promise.resolve(false) };
  const waits = ops.map((op) => new Promise<boolean>((resolve) => op.waiters.push(resolve)));
  return { value, confirmed: Promise.all(waits).then((results) => results.every(Boolean)), settled: durableWait(ops) };
}

// ── 읽기(동기) ───────────────────────────────────────────────────────────────────
// 저장소가 든 객체는 밖에 내주지 않는다 — 받은 쪽이 고치면 저장소 값이 바뀐다. 내주는 것은 **씬별 사본**이다.
// 사본은 씬 객체마다 한 번만 만든다(글자로 바꿨다가 다시 읽는다 — 종전 localStorage 가 주던 것과 같은
// 정규화: undefined 필드가 빠진다). 안 바뀐 씬은 같은 사본을 다시 주므로, 읽기 비용이 '바뀐 씬의 크기'다.
// 종전에는 읽을 때마다 버킷 전체를 글자로 바꿨다가 다시 읽어, 편집마다 전체 양에 비례하는 시간이 들었다
// (15MB 에서 약 25ms, 44MB 에서 약 65ms 실측).
// ★그래서 **받은 씬은 고치지 않는다** — 같은 사본을 다른 독자도 받는다. 개발·시험 빌드에서는 사본을 얼려 두어
//  고치려 하면 그 자리에서 던진다. 목록(배열)은 매번 새로 준다 — 정렬·거르기·더하기는 마음대로 해도 된다.
interface SceneView {
  readonly text: string;
  copy: Scene;
}
const viewOfScene = new WeakMap<Scene, SceneView>();
// 카메라만 바뀐 씬은 사본을 다시 글자화하지 않는다 — 카메라 쓰기는 {...s, camera} 로 카드·연결 배열을 그대로 공유한다(scenes.ts writeScenePatch).
//  그 카드 배열을 쓴 마지막 원본·사본을 기억해 두고, 카메라 말고 모든 칸이 같은 참조면 옛 사본 칸 + 카메라 복사로 짓는다
//  (2,000장 씬을 주기 읽기 — Comfy 복구·자산 참조 점검 — 마다 통째 왕복했다, 12-02 프로파일). 기억은 카드 배열 키 WeakMap 이라 지운 씬을 붙잡지 않는다.
//  ★제품 빌드(얼리지 않음)에서 받은 사본을 고치면 공유 칸이 새 세대 사본까지 번진다 — '받은 씬은 고치지 않는다' 계약이 그대로 전제다.
const lastViewOfCards = new WeakMap<object, { source: Scene; view: SceneView }>();
const hasOwn = (value: object, key: string) => Object.prototype.hasOwnProperty.call(value, key);
const plainScene = (scene: Scene) => Object.getPrototypeOf(scene) === Object.prototype && typeof (scene as { toJSON?: unknown }).toJSON !== "function";
function onlyCameraDiffers(prev: Scene, next: Scene): boolean {
  const before = prev as unknown as Record<string, unknown>, after = next as unknown as Record<string, unknown>;
  const keys = Object.keys(after).filter((key) => key !== "camera");
  if (keys.length !== Object.keys(before).filter((key) => key !== "camera").length) return false;
  return keys.every((key) => hasOwn(before, key) && before[key] === after[key]);
}
function fullView(scene: Scene): SceneView {
  const text = JSON.stringify(scene);
  const copy = JSON.parse(text) as Scene;
  if (FREEZE) deepFreeze(copy);
  return { text, copy };
}
function cameraOnlyView(prev: { source: Scene; view: SceneView }, scene: Scene): SceneView | null {
  if (!plainScene(prev.source) || !plainScene(scene) || !onlyCameraDiffers(prev.source, scene)) return null;
  const old = prev.view.copy as unknown as Record<string, unknown>;
  // 카메라는 {camera} 째 왕복 — 없음·undefined·함수는 빠지고 안쪽 NaN 은 null, toJSON 열쇠도 통째 왕복과 같다
  const camera = (JSON.parse(JSON.stringify({ camera: scene.camera })) as { camera?: unknown }).camera;
  const entries: Array<[string, unknown]> = [];
  for (const key of Object.keys(scene)) { // 통째 왕복과 같은 키 순서 · fromEntries 는 '__proto__' 도 자기 칸으로 만든다
    if (key === "camera") { if (camera !== undefined) entries.push([key, camera]); }
    else if (hasOwn(old, key)) entries.push([key, old[key]]); // 옛 사본에 없던 칸(undefined·함수)은 왕복에서도 빠진다
  }
  const copy = Object.fromEntries(entries) as unknown as Scene;
  if (FREEZE) deepFreeze(copy); // 공유 칸은 이미 얼어 있어 건너뛴다
  let text: string | undefined;
  return { copy, get text() { return (text ??= JSON.stringify(scene)); } }; // DB 미러가 읽을 때 이 원본에서 한 번
}
function viewOf(scene: Scene): SceneView {
  let view = viewOfScene.get(scene);
  if (!view) {
    const cards = scene.cards as unknown;
    const keyed = cards !== null && typeof cards === "object" ? (cards as object) : null;
    const prev = keyed ? lastViewOfCards.get(keyed) : undefined;
    view = (prev && prev.source !== scene && cameraOnlyView(prev, scene)) || fullView(scene);
    viewOfScene.set(scene, view);
    if (keyed) lastViewOfCards.set(keyed, { source: scene, view });
  }
  return view;
}
const owns = (all: ScenesByProject, key: string): boolean => Object.prototype.hasOwnProperty.call(all, key);
const copiesOf = (all: ScenesByProject, key: string): Scene[] =>
  owns(all, key) ? all[key].map((scene) => viewOf(scene).copy) : [];

/** 앱이 보는 값(확정 + 아직 확정 안 된 내 편집). */
export const readWorkingBucket = (key: string): Scene[] => {
  ensureMemoryStoreOutsideBrowser();
  return copiesOf(working, key);
};
export const hasWorkingBucket = (key: string): boolean => {
  ensureMemoryStoreOutsideBrowser();
  return owns(working, key);
};
/** 화면 값 기준 씬 하나의 존재·카메라만 — 읽기 사본(씬 전체 글자화)을 만들지 않는다. 카메라는 복사값(작업본 객체를 내주지 않는다). */
export const readWorkingSceneCamera = (key: string, id: string): { exists: boolean; camera?: { z: number; x: number; y: number } } => {
  ensureMemoryStoreOutsideBrowser();
  const scene = owns(working, key) ? working[key].find((s) => s.id === id) : undefined;
  if (!scene) return { exists: false };
  return scene.camera ? { exists: true, camera: { z: scene.camera.z, x: scene.camera.x, y: scene.camera.y } } : { exists: true };
};
/** 화면 값 기준 버킷의 씬 수 — 새 씬 기본 이름("씬 N")을 접수 시점에 정하는 데 쓴다. */
export const workingBucketLength = (key: string): number => {
  ensureMemoryStoreOutsideBrowser();
  return working[key]?.length ?? 0;
};
/** 저장소에 확정된 값만. DB 미러·복구 판정은 이것을 본다. */
export const readConfirmedBucket = (key: string): Scene[] => copiesOf(confirmed, key);

/** 카드 전송의 세대 확인은 미확정 편집을 재생하지 않고 확정된 합류 기록만 읽는다. */
export function readConfirmedNotebookJoin(account: string): { restoreGeneration?: string } | null {
  if (!hubHasFeature("scene_writer_confirm_v1") || !ready || baselineStale || !confirmedNotebookMeta || notebookWriteHolds.size) return null;
  const joined = confirmedNotebookMeta[notebookKey("nj", account)] as { restoreGeneration?: string } | undefined;
  return joined ? { restoreGeneration: joined.restoreGeneration } : null;
}
/** 닫기 전송 전용: 확인된 판 위에 아직 IDB에 못 쓴 동기 편집과 같은 의도 id를 재생한다.
 * 성공 응답/영속화로 취급하지 않는다. 표식 꺼짐·다른 창의 재읽기 중에는 쓰지 않는다. */
export function readSceneStoreForClose(): { scenes: ScenesByProject; meta: StoreValues } | null {
  if (!hubHasFeature("scene_writer_confirm_v1") || !ready || baselineStale || !confirmedNotebookMeta || notebookWriteHolds.size) return null;
  setAsidePendingWrites(true);
  const all = { ...confirmed }, meta = { ...confirmedNotebookMeta };
  try {
    for (const op of pending) {
      if (op.confirmedOnly || op.aside || op.handed || op.poisoned) continue;
      const before = { ...all };
      replayOwned(all, op);
      // 저장 재생과 같은 판정 — 고친 확정본 위에서 틀린 항목을 늘리는 연산은 닫기 전송에 싣지 않는다(Codex 리뷰 P1, 닫히는 중이라 알리지 않는다)
      if (shapeRegression(before, all)) { restoreBuckets(all, before); continue; }
      recordNotebookChanges(before, all, meta, op.intentId);
    }
    return { scenes: all, meta };
  } catch { return null; }
}
export const hasConfirmedBucket = (key: string): boolean => owns(confirmed, key);
/** 확정본을 씬별 **글자**로 — DB 미러가 올리는 모양 그대로다. 안 바뀐 씬은 다시 글자로 바꾸지 않는다. */
export const readConfirmedTexts = (key: string): Array<{ id: string; name: string; text: string }> =>
  owns(confirmed, key)
    ? confirmed[key].map((scene) => ({ id: scene.id, name: scene.name, text: viewOf(scene).text }))
    : [];

/** working 전체의 사본 — 시험·실측용. 제품 코드는 버킷 단위 읽기를 쓴다. */
export function readScenesCache(): ScenesByProject {
  ensureMemoryStoreOutsideBrowser();
  return structuredClone(working);
}

// 브라우저가 아닌 런타임(시험의 jsdom)에서는 부팅 게이트를 거치지 않고도 읽고 쓸 수 있게 메모리로
// 연다. ★브라우저에서는 indexedDB 가 늘 존재하므로 이 경로로 빠지지 않는다.
function ensureMemoryStoreOutsideBrowser(): void {
  if (ready || typeof indexedDB !== "undefined") return;
  memory = memory ?? new Map<string, unknown>([[K_LAYOUT, 2]]);
  ready = true;
}

// ── 부팅 ────────────────────────────────────────────────────────────────────
/** 옛 저장소(localStorage)가 옮기던 순간 어떤 상태였나 — 부팅 쪽(sceneBoot)이 재서 넘긴다. */
export interface LegacyDiagnosis {
  /** 옛 저장소에 든 씬 자료의 글자 수. 못 쟀으면 null. */
  legacyChars: number | null;
  /** 옛 저장소 전체(모든 키)의 글자 수 — 한도(보통 약 500만 글자)에 견줄 값. 못 쟀으면 null. */
  storageChars: number | null;
  /** 작은 시험 쓰기의 결과. quota = 할당량 초과로 실패(가득 차 있었다), ok = 써졌다, unknown = 확인 못 함. */
  probe: "ok" | "quota" | "unknown";
}
/**
 * 처음 옮길 때 남기는 기록. "그 PC 에서 연결이 안 붙던 것이 정말 저장 칸이 찼기 때문이었나"를 나중에 그 PC 에서
 * 확인하려고 둔다(2026-10-07 신고 때 그 PC 의 저장량을 받지 못했다). 원인을 가리는 **단서**일 뿐 확증은 아니다 —
 * 시험 쓰기가 됐다고 씬을 저장할 여유가 있었다는 뜻은 아니다.
 */
export interface SceneMigrationInfo extends LegacyDiagnosis {
  /** 옮긴 시각(ISO). */
  at: string;
  /** 옮긴 씬 수(모든 계정). */
  sceneCount: number;
}

export type SceneStoreInit =
  | { kind: "ready"; migrated: boolean; absorbed: SceneAbsorbPlan | null }
  /** IDB 를 쓸 수 없다 — 화면은 오류·재시도에 머물러야 한다. 빈 데이터로 진행하면 안 된다. */
  | { kind: "failed"; error: string };

const failed = (error: string): SceneStoreInit => {
  ready = false;
  return { kind: "failed", error };
};

/**
 * 저장소를 연다. 처음이면 옛 저장소에서 1회 이관하고, 그 뒤에는 옛 저장소에 남은 변경을 흡수한다.
 *
 * @param readLegacy 옛 저장소(localStorage)의 씬 묶음. 없거나 못 읽으면 null.
 * @param legacyMark 바깥에 적힌 이관 표식(없으면 null).
 * @param writeLegacyMark 바깥 표식을 적는다. **적혔는지**를 돌려준다(조용한 실패 금지).
 * @param diagnoseLegacy 옛 저장소의 상태를 잰다 — **처음 옮길 때만** 불리고, 던져도 이관은 진행한다.
 */
export async function initSceneStore(
  readLegacy: () => ScenesByProject | null,
  legacyMark: LegacyMark | null,
  writeLegacyMark: (mark: LegacyMark) => boolean,
  diagnoseLegacy?: () => LegacyDiagnosis,
): Promise<SceneStoreInit> {
  try {
    if (typeof indexedDB === "undefined") memory = memory ?? new Map();
    else db = db ?? (await openDb());
    const legacy = shapedBuckets(readLegacy());
    let migrated = false;

    // ① 분류용 1차 조회. 아래 쓰기는 전부 트랜잭션 안에서 **다시 확인하고** 쓴다 — 그 사이 다른 창이
    //    먼저 했으면 덮지 않는다.
    const INIT_KEYS = [K_LAYOUT, K_LEGACY_SCENES, K_GENERATION];
    const never = () => false;
    // 저장소가 이미 초기화돼 있는가 — 씬별 키 배치의 표식이 있거나, 풀어야 할 옛 배치가 있다.
    const initialized = (meta: StoreValues) => meta[K_LAYOUT] === 2 || meta[K_LEGACY_SCENES] !== undefined;
    let head = (await readStore(INIT_KEYS, never)).meta;
    if (head[K_LAYOUT] !== 2 && head[K_LEGACY_SCENES] !== undefined) {
      // (v1) 옛 배치(씬 전체가 한 키)로 저장돼 있다 → 씬별 키로 푼다. 버전·세대·흡수 기준·충돌은 같은 키라
      //      그대로 두고, 옛 키는 지운다. 한 트랜잭션이라 중간에 끊겨도 옛 배치 그대로 남아 다음에 다시 한다.
      await storeTx(INIT_KEYS, never, (meta) => {
        if (meta[K_LAYOUT] === 2 || meta[K_LEGACY_SCENES] === undefined) return NO_WRITE; // 다른 창이 먼저 풀었다
        const unpacked = diffScenes({}, shapedBuckets(meta[K_LEGACY_SCENES] as ScenesByProject) ?? {});
        return { puts: [...unpacked.puts, [K_LAYOUT, 2]], deletes: [K_LEGACY_SCENES] };
      });
      head = (await readStore(INIT_KEYS, never)).meta;
    }
    if (head[K_LAYOUT] !== 2) {
      if (legacyMark?.state === "committed") {
        // (a) 이관을 끝냈는데 IDB 가 사라졌다(사이트 데이터 삭제 등). 옛 저장소를 '최신'으로 되살리면
        //     이관 뒤의 작업이 통째로 옛 상태로 돌아간다 — 되살리지 않고 **빈 상태로 열어** DB 백업
        //     복구에 맡긴다(옛 저장소는 남아 있으므로 자료가 사라지는 것은 아니다).
        await storeTx(INIT_KEYS, never, (meta) =>
          initialized(meta)
            ? NO_WRITE
            : {
                puts: [
                  [K_LAYOUT, 2],
                  [K_VERSION, 1],
                  [K_BASE, legacy ?? {}],
                  [K_GENERATION, legacyMark.generation],
                  [K_CONFLICTS, []],
                ],
                deletes: [],
              },
        );
      } else {
        // (b) 표식이 'pending' = 첫 이관이 중간에 끊겼다 → 옛 저장소가 아직 정답이므로 다시 이관.
        // (c) 표식이 없다 = 처음 이관.
        const next = legacy ?? {};
        const generation =
          legacyMark?.generation ?? `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
        // 진단은 표식을 적기 전에 잰다(표식 한 줄이 시험 쓰기의 결과를 바꾸지 않게). 진단이 던져도 옮기는 일은 한다.
        let diagnosis: LegacyDiagnosis = { legacyChars: null, storageChars: null, probe: "unknown" };
        try {
          diagnosis = diagnoseLegacy?.() ?? diagnosis;
        } catch {
          // 재지 못했다 — 기록에는 '확인 못 함'으로 남는다
        }
        const info: SceneMigrationInfo = {
          ...diagnosis,
          at: new Date().toISOString(),
          sceneCount: Object.values(next).reduce((sum, scenes) => sum + scenes.length, 0),
        };
        // ★표식을 먼저, **적혔는지 확인하고** 남긴다. 조용히 실패하면 다음 실행이 (c)로 보고 다시
        //  이관하는데, 그 사이의 작업이 옛 내용으로 덮인다.
        if (!writeLegacyMark({ state: "pending", generation })) {
          return failed("이관 표식을 남기지 못했습니다(저장소 접근 차단)");
        }
        await storeTx(INIT_KEYS, never, (meta) => {
          if (initialized(meta)) return NO_WRITE; // 다른 창이 먼저 이관했다
          migrated = true;
          return {
            puts: [
              ...diffScenes({}, next).puts,
              [K_LAYOUT, 2],
              [K_VERSION, 1],
              [K_BASE, next],
              [K_GENERATION, generation],
              [K_CONFLICTS, []],
              [K_MIGRATION, info], // 실제로 옮긴 이 트랜잭션에서만 쓴다 — 다른 창이 먼저 옮겼으면 그 창의 기록이 남는다
            ],
            deletes: [],
          };
        });
        // ★확정 표식도 실패를 삼키지 않는다. 'pending' 이 남은 채로 쓰다가 IDB 가 사라지면 다음 실행이
        //  (b)로 보고 낡은 옛 저장소를 다시 이관해 그동안의 작업을 덮는다.
        if (!writeLegacyMark({ state: "committed", generation })) {
          return failed("이관 표식을 확정하지 못했습니다(저장소 접근 차단)");
        }
      }
    } else if (legacyMark?.state !== "committed") {
      // 저장소에 씬이 있는데 표식이 확정이 아니다 = 확정 기록만 실패했다. 지금 고쳐 둔다.
      const generation = legacyMark?.generation ?? String(head[K_GENERATION] ?? "");
      if (!writeLegacyMark({ state: "committed", generation })) {
        return failed("이관 표식을 고치지 못했습니다(저장소 접근 차단)");
      }
    }

    // ② 최신 상태를 **한 트랜잭션에서** 읽고, 옛 저장소에 남은 변경을 흡수한다(이벤트를 놓쳤어도
    //    여기서 따라잡는다). 이 결과가 confirmed·working 의 출발점이다.
    ready = true;
    pending = [];
    confirmedVersion = -1; // 첫 트랜잭션이 반드시 '바깥 변화'로 보고 working 을 계산하게
    // 쓰기가 멈춘 동안(캔버스가 다른 창에 떠 있다)은 읽기만 한다 — 옛 저장소 흡수는 그 창이 한다. 이 창의 낡은 원문이 그 창이 흡수한 것을 되돌리지 않게
    const absorbed = await absorbInTx(writesPaused() || !managementGate(false) ? null : legacy);
    if (absorbed === false) return failed("저장소를 열었지만 첫 정리에 실패했습니다");
    return { kind: "ready", migrated, absorbed };
  } catch (error) {
    return failed(error instanceof Error ? error.message : String(error));
  }
}

// 충돌은 **해결될 때까지 남아야** 한다. 기준(B)은 흡수 뒤 최신으로 올라가므로, 다음에 열면 L=B 가 되어
// 같은 충돌이 다시 잡히지 않는다 — 저장해 두지 않으면 조용히 사라진다(Codex 리뷰·브라우저 실측에서 재현).
function mergeConflicts(kept: SceneAbsorbConflict[], found: SceneAbsorbConflict[]): SceneAbsorbConflict[] {
  const byKey = new Map(kept.map((c) => [`${c.bucket}\u0000${c.sceneId}`, c]));
  for (const c of found) byKey.set(`${c.bucket}\u0000${c.sceneId}`, c); // 새 것이 이긴다
  return [...byKey.values()];
}

/** 옛 저장소 내용을 흡수한다. legacy 가 null 이면 최신 상태를 읽어 오기만 한다. false = 트랜잭션 실패. */
async function absorbInTx(legacy: ScenesByProject | null): Promise<SceneAbsorbPlan | null | false> {
  let plan: SceneAbsorbPlan | null = null;
  let merged: SceneAbsorbConflict[] = [];
  let blocked = false;
  const ok = await runStoreTx(
    [K_BASE, K_CONFLICTS],
    (live, current) => {
      // ★기준(B)·충돌도 **트랜잭션 안에서 읽는다** — 창마다 들고 있는 사본으로 판정하면 다른 창이
      //  이미 확정한 기준을 못 보고 오판하거나, 그 창이 보존한 충돌을 지운다.
      const base = (current[K_BASE] as ScenesByProject | undefined) ?? null;
      const kept = (current[K_CONFLICTS] as SceneAbsorbConflict[] | undefined) ?? [];
      merged = kept;
      if (!legacy) return { changed: false, entries: [] };
      if (!managementGate(false)) { blocked = true; return { changed: false, entries: [] }; }
      // 합류한 계정의 옛 localStorage는 보관 원본이다. 다시 흡수하면 첫 합류 뒤 옛 탭이 돌아온다.
      // 가입하지 않은 계정은 종전 흡수 계약을 그대로 적용한다.
      const joined = (bucket: string) => Boolean(current[notebookKey("nj", bucket.split("::")[0])]);
      const unjoined = (all: ScenesByProject) => Object.fromEntries(Object.entries(all).filter(([bucket]) => !joined(bucket)));
      plan = planAbsorption(base ? unjoined(base) : null, unjoined(live), unjoined(legacy));
      plan.next = { ...plan.next, ...Object.fromEntries(Object.entries(live).filter(([bucket]) => joined(bucket))) };
      merged = mergeConflicts(kept, plan.conflicts);
      const entries: Entries = [
        [K_BASE, { ...Object.fromEntries(Object.entries(base ?? {}).filter(([bucket]) => joined(bucket))), ...unjoined(legacy) }],
        [K_CONFLICTS, merged],
      ];
      if (!plan.changed) return { changed: false, entries, notify: plan.conflicts.length > 0 };
      for (const key of Object.keys(live)) delete live[key];
      Object.assign(live, plan.next);
      return { changed: true, entries };
    },
    () => {
      conflictList = merged;
    },
  );
  return ok && !blocked ? plan : false;
}

/** 처음 옮길 때의 진단 기록. 옮긴 적이 없거나(새 설치) 기록을 남기기 전 판에서 옮겼으면 null. */
export async function readSceneMigrationInfo(): Promise<SceneMigrationInfo | null> {
  if (!ready || !(await ensureDb())) return null;
  try {
    const { meta } = await readStore([K_MIGRATION], () => false);
    return (meta[K_MIGRATION] as SceneMigrationInfo | undefined) ?? null;
  } catch {
    return null;
  }
}

/** 옛 판 창이 옛 저장소에 썼다(storage 이벤트) — 그 변경을 흡수한다. */
export async function absorbLegacyScenes(legacy: ScenesByProject): Promise<SceneAbsorbPlan | null> {
  if (!ready || !managementGate(false)) return null;
  const plan = await absorbInTx(shapedBuckets(legacy));
  return plan === false ? null : plan;
}

/**
 * 옛 저장소에서 읽은 묶음을 저장소가 다룰 수 있는 모양으로 — 배열이 아닌 버킷, id 없는 항목, 같은 id 의 둘째
 * 이후는 뺀다. 씬별 키는 (버킷, id)로 자리를 정하므로 이 셋은 담을 수 없다(흡수 판정도 같은 기준으로 본다 —
 * sceneAbsorb 의 indexOf). 옛 저장소는 지우지 않으므로 빠진 것이 사라지지는 않는다.
 * ★넘겨받은 씬 객체는 저장소가 그대로 가진다(복제하지 않는다) — 호출부는 넘긴 뒤 고치지 않는다.
 */
function shapedBuckets(raw: ScenesByProject | null): ScenesByProject | null {
  if (!raw || typeof raw !== "object") return null;
  const out: ScenesByProject = {};
  for (const [bucket, list] of Object.entries(raw)) {
    if (!Array.isArray(list) || bucket in Object.prototype) continue;
    const seen = new Set<string>();
    out[bucket] = list.filter((scene) => {
      if (!scene || typeof scene !== "object" || typeof scene.id !== "string" || seen.has(scene.id)) return false;
      seen.add(scene.id);
      return true;
    });
  }
  return out;
}

// ── 충돌 정리·전체 추출/가져오기 ───────────────────────────────────────────────────
/**
 * 한 버킷의 충돌을 정리한다 — 옛 창 쪽 내용(theirs)을 **새 씬으로 살려 두고** 충돌 목록에서 뺀다.
 * 내 쪽 씬은 건드리지 않는다(충돌 당시의 mine 은 스냅샷일 뿐, 지금 씬을 그것으로 되돌리지 않는다).
 * 사본 추가와 충돌 제거를 **한 트랜잭션**에서 하고, 그 안에서 충돌을 다시 읽는다 — 두 창이 같은
 * 사본을 중복으로 만들거나, 그사이 새로 생긴 충돌을 지우지 않게.
 * @param place 버킷의 씬 목록에 옛 창 쪽 내용을 놓은 **새 목록**을 준다(보통은 사본을 뒤에 더한다. 같은 씬의
 *              손대지 않은 사본이 이미 있으면 그 자리를 갈아 끼울 수 있다). 트랜잭션 안에서 한 번만 불린다.
 * @returns copied = 새로 더한 사본 수, refreshed = 있던 사본을 최신으로 갈아 끼운 수,
 *          keptMine = 옛 창이 지웠던(내 것만 남은) 충돌 수. 실패면 null.
 */
export async function settleConflictsAsCopies(
  bucketKey: string,
  place: (scenes: Scene[], theirs: Scene) => Scene[],
): Promise<{ copied: number; refreshed: number; keptMine: number } | null> {
  if (!managementGate(false)) return null;
  let copied = 0;
  let refreshed = 0;
  let keptMine = 0;
  let remaining: SceneAbsorbConflict[] = [];
  let applied = false;
  const ok = await runStoreTx(
    [K_CONFLICTS],
    (live, current) => {
      if (!managementGate(false)) return { changed: false, entries: [] };
      applied = true;
      const all = (current[K_CONFLICTS] as SceneAbsorbConflict[] | undefined) ?? [];
      const mine = all.filter((c) => c.bucket === bucketKey);
      remaining = all.filter((c) => c.bucket !== bucketKey); // 다른 계정 버킷의 충돌은 그 계정이 정리한다
      if (!mine.length) return { changed: false, entries: [] };
      let list = live[bucketKey] || [];
      for (const conflict of mine) {
        if (!conflict.theirs) {
          keptMine += 1;
          continue;
        }
        const next = place(list, conflict.theirs);
        if (!allowedChanges({ [bucketKey]: list }, { [bucketKey]: next })) { remaining.push(conflict); continue; }
        if (next.length > list.length) copied += 1;
        else refreshed += 1;
        list = next;
      }
      const changed = copied + refreshed > 0;
      if (changed) live[bucketKey] = list;
      return { changed, entries: [[K_CONFLICTS, remaining]], notify: true };
    },
    () => {
      if (applied) conflictList = remaining;
    },
  );
  return ok && applied ? { copied, refreshed, keptMine } : null;
}

export interface SceneStoreDump {
  buckets: ScenesByProject;
  conflicts: SceneAbsorbConflict[];
}

/**
 * 저장소 내용 전체를 **한 시점**으로 읽는다 — 전체 내보내기용. 버킷 키·씬 id·빈 버킷 그대로.
 * ★아직 확정 안 된 내 편집도 싣는다. 저장소가 막혀서 내보내는 것이라면 그 편집이야말로 건져야 할 것이다.
 *  저장소를 읽지도 못하면 화면 값을 그대로 준다 — 내보내기는 저장소 사정으로 실패하지 않는다.
 */
export function dumpSceneStore(): Promise<SceneStoreDump> {
  setAsidePendingWrites(true);
  return enqueueTx(async () => {
    const aside = pending.filter((op) => op.aside); // 아직 충돌로 옮기지 못한 연산 — 씬에 재생하지 않고 충돌로 싣는다
    try {
      if (!(await ensureDb())) throw new Error("scene store not open");
      const { meta, scenes } = await readStore([K_CONFLICTS, K_LAYOUT], () => true);
      // 알아보지 못하는 저장소(지워졌다 새로 생긴 것)의 내용 위에 내 편집을 재생하면 건질 것이 거의 안 남는다 —
      // 그때는 아래 catch 로 가서 화면 값을 그대로 준다.
      assertKnownLayout(meta);
      const buckets: ScenesByProject = { ...scenes };
      for (const op of pending) {
        if (op.aside) continue;
        try {
          replayOwned(buckets, op);
        } catch {
          // 재생할 수 없는 연산 — 확정 때 버려지고 그 작업에 알린다. 내보내기에서는 건너뛴다.
        }
      }
      return {
        buckets,
        conflicts: [...((meta[K_CONFLICTS] as SceneAbsorbConflict[] | undefined) ?? []), ...setAsideConflicts(scenes ?? confirmed, pending.filter(op => op.aside))],
      };
    } catch {
      return { buckets: cloneStored(working), conflicts: cloneStored([...conflictList, ...setAsideConflicts(confirmed, aside)]) };
    }
  });
}

/** 한 버킷을 합친 결과. next 가 local 과 같은 배열이면 '바뀐 것 없음'이다. */
export interface SceneBucketMerge {
  next: Scene[];
  added: number;
  recovered: number;
}

/**
 * 전체 내보내기 파일을 저장소에 **합친다**(덮지 않는다). 버킷 키는 그대로 두고(빈 버킷도 만든다),
 * 버킷마다 무엇을 더할지는 mergeBucket 이 정한다(sceneArchive — 없는 씬은 더하고, 같은 id 인데 내용이
 * 다르면 사본으로 따로 둔다).
 * @param mergeBucket (지금 목록, 파일의 목록, 버킷 키) → 합친 목록. 트랜잭션 안에서 버킷마다 한 번만 불린다.
 * @returns 더한 씬 수 / 복구 사본 수. 실패면 null.
 */
export async function mergeSceneStoreDump(
  dump: SceneStoreDump,
  mergeBucket: (local: Scene[], incoming: Scene[], bucket: string) => SceneBucketMerge,
): Promise<{ added: number; recovered: number } | null> {
  if (!managementGate(true)) return null;
  let added = 0;
  let recovered = 0;
  let mergedConflicts: SceneAbsorbConflict[] = [];
  let applied = false;
  const ok = await runStoreTx(
    [K_CONFLICTS],
    (live, current) => {
      if (!managementGate(true)) return { changed: false, entries: [] };
      let changed = false;
      for (const [bucket, scenes] of Object.entries(dump.buckets)) {
        const local = live[bucket] || [];
        const out = mergeBucket(local, scenes || [], bucket);
        added += out.added;
        recovered += out.recovered;
        if (out.next !== local || !(bucket in live)) {
          live[bucket] = out.next;
          changed = true;
        }
      }
      const kept = (current[K_CONFLICTS] as SceneAbsorbConflict[] | undefined) ?? [];
      mergedConflicts = mergeConflicts(dump.conflicts || [], kept); // 지금 저장소의 충돌이 이긴다
      applied = true;
      return { changed, entries: [[K_CONFLICTS, mergedConflicts]], notify: true };
    },
    () => {
      conflictList = mergedConflicts;
    },
  );
  return ok && applied ? { added, recovered } : null;
}

// ── 창 사이 통지 ────────────────────────────────────────────────────────────
// localStorage 는 다른 창에 `storage` 이벤트를 보내 줬지만 **IndexedDB 는 아무 신호도 안 보낸다**.
// 확정된 뒤 알리고, 받은 창은 저장소에서 다시 읽어 confirmed 를 맞추고 working 을 다시 계산한다.
const CHANNEL_NAME = "mvhub-scenes";
// 이 판의 통지 글자 — 옛 판은 내용을 안 읽어 그대로 받고, 옛 판의 "saved" 는 쓰는 탭 규칙을 모르는 탭이 쓰고 있다는 뜻이다.
const SAVED_SIGNAL = "saved-writer";
const OLD_TAB_SIGNAL = "saved";
let channel: BroadcastChannel | null = null;
const externalSubs = new Set<() => void>();
const staleSubs = new Set<() => void>();
let externalReadFailed = false;
// 실패와 성공 신호가 같은 예약을 쓰며, 지속 실패의 재확인 비용은 점차 줄인다.
const META_RECOVERY_NOTIFY_MS = 5_000;
const META_RECOVERY_MAX_MS = 60_000;
let metaReadFailed = false; // 읽기 실패 또는 최신 아님 — 둘 다 재확인 대상이다.
let metaReadStale = false;
let metaRecoverySignalUsed = false;
let metaRecoveryDelay = META_RECOVERY_NOTIFY_MS;
let metaRecoveryNextAt = 0;
let metaRecoveryTimer: ReturnType<typeof setTimeout> | undefined;
const oldTabSubs = new Set<() => void>();

/** 저장소 읽기 실패·회복 — 씬 변경 알림과 분리해 보관본의 비교 기준만 다시 확인한다. */
export function subscribeSceneStoreStale(fn: () => void): () => void {
  staleSubs.add(fn);
  return () => {
    staleSubs.delete(fn);
    if (!staleSubs.size) resetMetaRecovery();
  };
}
function resetMetaRecovery(): void {
  metaReadFailed = false;
  metaReadStale = false;
  metaRecoverySignalUsed = false;
  metaRecoveryDelay = META_RECOVERY_NOTIFY_MS;
  metaRecoveryNextAt = 0;
  if (metaRecoveryTimer !== undefined) clearTimeout(metaRecoveryTimer);
  metaRecoveryTimer = undefined;
}
function notifySceneStoreStale(): void {
  if (externalReadFailed) return;
  externalReadFailed = true;
  staleSubs.forEach((fn) => { try { fn(); } catch { /* 구독자 오류로 읽기 실패 결과를 바꾸지 않는다. */ } });
}
function scheduleMetaRecovery(): void {
  if (!staleSubs.size) return; // 다시 구독하면 훅의 첫 읽기가 회복 필요 여부를 새로 판정한다.
  if (!metaReadFailed) {
    metaReadFailed = true;
    metaRecoveryNextAt = performance.now() + metaRecoveryDelay;
  }
  if (metaRecoveryTimer !== undefined) return;
  metaRecoveryTimer = setTimeout(() => {
    metaRecoveryTimer = undefined;
    metaRecoverySignalUsed = false;
    if (metaReadFailed) notifySceneStoreRecovery();
  }, Math.max(0, metaRecoveryNextAt - performance.now()));
}
function notifySceneStoreRecovery(): void {
  if (metaRecoveryTimer !== undefined) clearTimeout(metaRecoveryTimer);
  metaRecoveryTimer = undefined;
  if (metaReadFailed) {
    metaRecoveryDelay = Math.min(metaRecoveryDelay * 2, META_RECOVERY_MAX_MS);
    metaRecoveryNextAt = performance.now() + metaRecoveryDelay;
  }
  staleSubs.forEach((fn) => { try { fn(); } catch { /* 구독자 오류로 회복 결과를 바꾸지 않는다. */ } });
}
function clearExternalReadFailed(): void {
  if (externalReadFailed) {
    externalReadFailed = false;
    notifySceneStoreRecovery();
  } else if (metaReadFailed) {
    // 메타만 계속 실패해도 쓰기마다 읽지 않도록, 타이머 간격마다 성공 신호는 한 번만 앞당긴다.
    if (!metaReadStale && !metaRecoverySignalUsed) {
      metaRecoverySignalUsed = true;
      notifySceneStoreRecovery();
    } else scheduleMetaRecovery();
  }
}

/** 이 창이 한 편집이 아닌 이유로 씬이 바뀌었다(다른 창의 저장·옛 창 흡수·충돌 정리) — 목록을 다시 읽어야 한다. */
export function subscribeSceneStoreExternal(fn: () => void): () => void {
  externalSubs.add(fn);
  openChannel();
  return () => externalSubs.delete(fn);
}

const OLD_TAB_WARN_MS = 10 * 60 * 1000;

/** 업데이트 전에 열어 둔 탭이 쓰면 알린다 — 내용이 바뀌었든 아니든. 같은 창의 두 탭이면 옛 탭을 쓰는 동안 이 탭은 가려져 있으니 보일 때 띄운다.
 *  quiet — 지금 씬을 쓰지 않는 창(쉬는 탭·떠 있는 창을 둔 메인 창)은 알리지 않는다. */
export function watchOldTabWrites(warn: () => void, quiet: () => boolean): () => void {
  let held = false;
  let shownAt = -OLD_TAB_WARN_MS;
  const onWrite = () => {
    if (quiet()) return;
    if (document.visibilityState !== "visible") {
      held = true;
      return;
    }
    held = false;
    if (Date.now() - shownAt < OLD_TAB_WARN_MS) return;
    shownAt = Date.now();
    warn();
  };
  const onVisible = () => {
    if (held) onWrite();
  };
  oldTabSubs.add(onWrite);
  document.addEventListener("visibilitychange", onVisible);
  openChannel();
  return () => {
    oldTabSubs.delete(onWrite);
    document.removeEventListener("visibilitychange", onVisible);
  };
}

function openChannel(): void {
  if (channel || typeof BroadcastChannel === "undefined") return;
  channel = new BroadcastChannel(CHANNEL_NAME);
  channel.onmessage = (event: MessageEvent) => {
    if (event.data === OLD_TAB_SIGNAL) oldTabSubs.forEach((fn) => fn());
    void refreshFromStore();
  };
}

function announceWrite(): void {
  openChannel();
  channel?.postMessage(SAVED_SIGNAL);
}

/** 다른 창이 썼다 — 저장소를 다시 읽는다. 내 pending 이 있으면 그 김에 같이 확정한다. */
function refreshFromStore(): Promise<boolean> {
  if (pending.length) {
    let conflicts: SceneAbsorbConflict[] = conflictList;
    let conflictsChanged = false;
    return runStoreTx(
      [K_CONFLICTS],
      (_live, current) => {
        conflicts = (current[K_CONFLICTS] as SceneAbsorbConflict[] | undefined) ?? [];
        conflictsChanged = conflicts.length !== conflictList.length;
        return { changed: false, entries: [], notify: conflictsChanged };
      },
      () => {
        conflictList = conflicts;
      },
    ).then((ok) => {
      if (!ok) notifySceneStoreStale();
      return ok;
    });
  }
  return enqueueTx(async () => {
    if (!ready) return false;
    if (!(await ensureDb())) { notifySceneStoreStale(); return false; }
    // 버전이 그대로면 씬은 읽지 않는다(충돌 목록만 본다).
    const notebook = hubHasFeature("scene_writer_confirm_v1");
    let read: Awaited<ReturnType<typeof readStore>>;
    try {
      read = await readStore(
        [K_VERSION, K_CONFLICTS, K_LAYOUT],
        (found) => baselineStale || ((found[K_VERSION] as number | undefined) ?? 0) !== confirmedVersion,
        notebook,
      );
      assertKnownLayout(read.meta);
    } catch {
      notifySceneStoreStale();
      return false; // 못 읽었다(또는 알아보지 못하는 저장소다) — 지금 값을 그대로 둔다
    }
    const { meta, scenes } = read;
    const conflicts = (meta[K_CONFLICTS] as SceneAbsorbConflict[] | undefined) ?? [];
    const conflictsChanged = conflicts.length !== conflictList.length;
    conflictList = conflicts;
    if (!scenes) {
      clearExternalReadFailed();
      if (conflictsChanged) externalSubs.forEach((fn) => fn());
      return true;
    }
    confirmed = scenes;
    // 씬과 같은 판의 합류·의도·진행 기록이어야 카드 조작과 닫기 전송에 쓸 수 있다.
    confirmedNotebookMeta = notebook ? Object.fromEntries(Object.entries(meta).filter(([key]) => isNotebookMeta(key) || /^\["n[sw]",/.test(key))) : null;
    confirmedVersion = (meta[K_VERSION] as number | undefined) ?? 0;
    baselineStale = false;
    rebaseWorking();
    clearExternalReadFailed();
    externalSubs.forEach((fn) => fn());
    return true;
  });
}

/** 지금 접수돼 있는 연산을 바로 확정하러 보낸다(창이 가려질 때 등). 확정을 기다리지는 않는다. */
export function flushSceneStoreNow(): void {
  if (pending.length) void runStoreTx();
}

/**
 * 밀린 입력을 내보내고(flush) 접수된 연산이 모두 확정될 때까지 기다린다 — 밀린 연산이 없음을 본 그 자리에서 onSettled 를 부른다(await 뒤로 미루면 그 틈에 쓰기가 끼어든다).
 * 저장이 실패하거나 waitMs 안에 안 끝나면 false — 연산은 그대로 남아 저장소가 다시 시도한다.
 */
export async function settleSceneWrites(waitMs: number, flush: () => void = () => {}, onSettled: () => void = () => {}): Promise<boolean> {
  const deadline = Date.now() + waitMs;
  for (;;) {
    flush();
    if (!pending.length) {
      onSettled();
      return true;
    }
    const left = deadline - Date.now();
    if (left <= 0) return false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finished = await Promise.race([
      runStoreTx(),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), left);
      }),
    ]);
    clearTimeout(timer);
    if (!finished) return false;
  }
}

/** 저장소를 지금 다시 읽는다 — 떠 있던 캔버스 창이 닫힌 뒤 메인 창이 낡은 씬을 그리지 않게(lib/popupWindows). false = 읽지 못했다. */
export function refreshSceneStore(): Promise<boolean> {
  return refreshFromStore();
}

// ── 닫히는 창의 넘겨주기 ─────────────────────────────────────────────────────────
// 닫히는 페이지의 쓰기는 끝난다는 보장이 없다(앞 트랜잭션을 기다리는 쓰기는 출발하지 못하고, 트랜잭션도 메타를 읽은 뒤에야 put 한다).
// 그래서 캔버스 창은 닫힐 때 미확정 변경을 동기 호출로 메인 창에 넘긴다(docs/status/캔버스_닫는순간_2026-10-31.md).
export interface SceneHandover {
  bucket: string;
  leaseGeneration?: string | null;
  created: Scene[];
  changed: Scene[];
  removed: string[];
  order: string[] | null; // 씬 순서가 달라졌을 때만 — 늘 보내면 다른 창이 바꾼 순서를 되돌린다
  preserve?: boolean; // 원본에 재생하지 않는 옛 회차의 보존 자료(창 메모리 인계 전용).
}

/** 확정본 위에 밀린 연산을 재생한 결과와 확정본의 차이. 씬 단위다 — 버킷 통째로 넘기면 다른 창이 확정한 변경을 지운다(위 PENDING_MAX 주석). */
export function unconfirmedSceneWrites(includeHandovers = true): SceneHandover[] {
  setAsidePendingWrites(true);
  const next: ScenesByProject = { ...confirmed };
  for (const op of pending) {
    if (op.confirmedOnly || op.aside || op.handed || !includeHandovers && op.handover) continue; // 조건부 연산은 원래 목적 키와 조건으로 남긴다.
    try {
      replayOwned(next, op);
    } catch {
      // 재생할 수 없는 연산 — 확정 때도 버려진다.
    }
  }
  const normal = Object.entries(next).flatMap(([bucket, after]) => {
    const before = confirmed[bucket];
    if (after === before) return [];
    const was = new Map((before || []).map((scene) => [scene.id, scene]));
    const fresh = after.filter((scene) => was.get(scene.id) !== scene);
    const ids = new Set(after.map((scene) => scene.id));
    const removed = [...was.keys()].filter((id) => !ids.has(id));
    const order = before && sameIds(before, after) ? null : after.map((scene) => scene.id);
    if (!fresh.length && !removed.length && !order) return [];
    const account = bucket.split("::")[0];
    const generations = pending.filter((op) => !op.confirmedOnly && !op.aside && !op.handed && (includeHandovers || !op.handover)).map((op) => op.leaseGenerations[account]);
    const leaseGeneration = generations.every((value) => value === generations[0]) ? generations[0] : null;
    return [{ bucket, leaseGeneration, created: fresh.filter((scene) => !was.has(scene.id)), changed: fresh.filter((scene) => was.has(scene.id)), removed, order }];
  });
  const preserved: SceneHandover[] = pending.filter(op => op.aside && !op.handed && (includeHandovers || !op.handover)).flatMap(op =>
    (op.preservation ?? []).flatMap(conflict => {
      const scene = conflict.theirs ?? conflict.mine;
      return scene ? [{ bucket: conflict.bucket, leaseGeneration: op.leaseGenerations[conflict.bucket.split("::")[0]],
        created: [], changed: [scene], removed: [], order: null, preserve: true }] : [];
    }));
  return [...normal, ...preserved];
}

export const SCENE_UNLOAD_LIMIT = 2_000_000;
export const SCENE_UNLOAD_TTL = 120_000;
type UnloadJoin = { notebookId: string; history: string; restoreGeneration: string | null };
export interface SceneUnloadJournal {
  v: 1;
  id: string;
  account: string;
  createdAt: number;
  notebook: boolean;
  joinBase: UnloadJoin | null;
  buckets: Array<{ write: SceneHandover; bases: Record<string, string | null>; flyingBases?: Record<string, string | null>; orderBase: string[] | null }>;
}
const unloadFingerprint = (scene: Scene | undefined): string | null =>
  scene ? sha256Js(new TextEncoder().encode(JSON.stringify(scene))) : null;
const unloadJoin = (value: unknown): UnloadJoin | null => {
  if (!value) return null;
  const join = value as UnloadJoin;
  return { notebookId: join.notebookId, history: join.history, restoreGeneration: join.restoreGeneration ?? null };
};

/** pagehide 전용 동기 스냅샷. 미확정 연산과 기준은 같은 호출 안에서 읽는다. */
export function buildUnloadJournal(account: string): SceneUnloadJournal | null {
  if (!ready || baselineStale) return null;
  const notebook = hubHasFeature("scene_writer_confirm_v1");
  if (notebook && !confirmedNotebookMeta) throw new Error("notebook baseline unavailable");
  const writes = unconfirmedSceneWrites().filter(write => write.bucket.startsWith(`${account}::`));
  if (!writes.length) return null;
  // 이미 출발한 묶음만 닫힌 뒤 확정될 수 있으므로, 그 중간 판도 기준으로 인정한다.
  const flying: ScenesByProject = { ...confirmed };
  for (const op of pending) {
    if (!op.flying || op.confirmedOnly || op.aside || op.handed) continue;
    const before = { ...flying };
    try {
      replayOwned(flying, op);
      if (shapeRegression(before, flying)) restoreBuckets(flying, before);
    } catch { restoreBuckets(flying, before); }
  }
  return {
    v: 1, id: newSceneIntentId(), account, createdAt: Date.now(), notebook,
    joinBase: unloadJoin(confirmedNotebookMeta?.[notebookKey("nj", account)]),
    buckets: writes.map(write => {
      const before = confirmed[write.bucket] ?? [];
      const byId = new Map(before.map(scene => [scene.id, scene]));
      const flyingById = new Map((flying[write.bucket] ?? []).map(scene => [scene.id, scene]));
      const ids = [...write.created, ...write.changed].map(scene => scene.id).concat(write.removed);
      const bases = Object.fromEntries(ids.map(id => [id, unloadFingerprint(byId.get(id))]));
      const flyingBases = Object.fromEntries(ids.flatMap(id => {
        const fingerprint = unloadFingerprint(flyingById.get(id));
        return fingerprint === bases[id] ? [] : [[id, fingerprint]];
      }));
      return { write, bases, ...(Object.keys(flyingBases).length ? { flyingBases } : {}),
        orderBase: write.order === null ? null : before.map(scene => scene.id) };
    }),
  };
}

/** 새 씬의 모양은 입구에서, 기존 씬의 모양 퇴행은 재생할 저장본과 견준다. */
export function parseUnloadJournal(raw: string, account: string, now = Date.now()): SceneUnloadJournal | null {
  if (raw.length > SCENE_UNLOAD_LIMIT) return null;
  const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
  const id = (value: unknown): value is string => typeof value === "string" && value.length > 0;
  const ids = (value: unknown): value is string[] => Array.isArray(value) && value.every(id) && new Set(value).size === value.length;
  const fingerprint = (value: unknown): boolean => value === null || (typeof value === "string" && /^[a-f0-9]{64}$/.test(value));
  const scene = (value: unknown): value is Scene => object(value) && id(value.id) && typeof value.name === "string"
    && typeof value.created_at === "number" && Number.isFinite(value.created_at);
  try {
    const journal: unknown = JSON.parse(raw);
    if (!object(journal) || journal.v !== 1 || !id(journal.id) || journal.account !== account || typeof journal.notebook !== "boolean"
      || typeof journal.createdAt !== "number" || !Number.isFinite(journal.createdAt)
      || now - journal.createdAt < 0 || now - journal.createdAt > SCENE_UNLOAD_TTL || !Array.isArray(journal.buckets) || !journal.buckets.length) return null;
    const join = journal.joinBase;
    if (join !== null && (!object(join) || typeof join.notebookId !== "string" || typeof join.history !== "string"
      || (join.restoreGeneration !== null && typeof join.restoreGeneration !== "string"))) return null;
    const normalBuckets = new Set<string>();
    for (const item of journal.buckets) {
      if (!object(item) || !object(item.write) || !object(item.bases)) return null;
      const write = item.write;
      const bases = item.bases;
      if (!id(write.bucket) || !write.bucket.startsWith(`${account}::`) || write.bucket.length <= account.length + 2
        || !Array.isArray(write.created) || !write.created.every(value => scene(value) && wrongShape(value) === 0)
        || !Array.isArray(write.changed) || !write.changed.every(scene)
        || !ids(write.removed) || (write.order !== null && !ids(write.order))
        || (write.preserve !== undefined && typeof write.preserve !== "boolean")
        || (write.leaseGeneration !== undefined && write.leaseGeneration !== null && !id(write.leaseGeneration))) return null;
      const touched = [...write.created, ...write.changed].map(scene => scene.id).concat(write.removed);
      if (new Set(touched).size !== touched.length || Object.keys(item.bases).length !== touched.length) return null;
      if (touched.some(key => !Object.prototype.hasOwnProperty.call(bases, key) || !fingerprint(bases[key]))) return null;
      if (item.flyingBases !== undefined && (!object(item.flyingBases)
        || Object.entries(item.flyingBases).some(([key, value]) => !touched.includes(key) || !fingerprint(value)))) return null;
      if ((write.order === null) !== (item.orderBase === null) || (item.orderBase !== null && !ids(item.orderBase))) return null;
      if (write.preserve) {
        if (write.order !== null) return null;
      } else {
        if (normalBuckets.has(write.bucket)) return null;
        normalBuckets.add(write.bucket);
        const order = write.order;
        if (write.created.some(scene => bases[scene.id] !== null)
          || [...write.changed.map(scene => scene.id), ...write.removed].some(key => bases[key] === null)
          || (Array.isArray(order) && write.removed.some(key => order.includes(key)))) return null;
      }
    }
    return journal as unknown as SceneUnloadJournal;
  } catch { return null; }
}

/** 일지·씬·충돌·공책 의도를 한 트랜잭션으로 확정한다. 권한은 실행 시점에도 다시 확인한다. */
export async function adoptUnloadJournal(journal: SceneUnloadJournal, canRecover: () => boolean): Promise<{ ok: boolean; orderConflict: boolean }> {
  let orderConflict = false;
  if (!canRecover()) return { ok: false, orderConflict };
  const processedKey = notebookKey("uj", journal.account), joinKey = notebookKey("nj", journal.account);
  const ok = await runStoreTx([processedKey, joinKey], (all, meta) => {
    const now = Date.now();
    if (now - journal.createdAt > SCENE_UNLOAD_TTL) return { changed: false, entries: [], unloadRecovery: true };
    if (!canRecover() || now < journal.createdAt) throw new Error("unload recovery authority changed");
    const processed = Object.fromEntries(Object.entries((meta[processedKey] ?? {}) as Record<string, number>).filter(([, expiry]) => expiry >= now));
    if (Object.prototype.hasOwnProperty.call(processed, journal.id)) return { changed: false, entries: [], unloadRecovery: true };
    const joined = JSON.stringify(unloadJoin(meta[joinKey])) === JSON.stringify(journal.joinBase);
    const conflicts = [...((meta[K_CONFLICTS] as SceneAbsorbConflict[] | undefined) ?? [])];
    const oldConflictCount = conflicts.length;
    let changed = false;
    for (const { write, bases, flyingBases, orderBase } of journal.buckets) {
      const bucket = write.bucket;
      const originalOrder = (all[bucket] ?? []).map(scene => scene.id);
      const targets: Array<[string, Scene | null]> = [...write.created, ...write.changed].map(scene => [scene.id, scene]);
      targets.push(...write.removed.map(id => [id, null] as [string, null]));
      for (const [id, theirs] of targets) {
        const list = all[bucket] ?? [], mine = list.find(scene => scene.id === id) ?? null;
        const theirsText = JSON.stringify(theirs);
        if (JSON.stringify(mine) === theirsText) continue;
        const next = theirs ? (mine ? list.map(scene => scene.id === id ? theirs : scene) : [...list, theirs]) : list.filter(scene => scene.id !== id);
        const candidate = { ...all, [bucket]: next };
        if (shapeRegression(all, candidate) || (!mine && theirs && wrongShape(theirs) > 0)) continue;
        const fingerprint = unloadFingerprint(mine ?? undefined);
        if (!write.preserve && joined && (fingerprint === bases[id] || fingerprint === flyingBases?.[id])
          && allowedChanges(all, candidate, undefined, true, true)) {
          all[bucket] = next;
          changed = true;
        } else if ((!theirs || wrongShape(theirs) === 0)
          && !conflicts.some(item => item.bucket === bucket && item.sceneId === id && JSON.stringify(item.theirs) === theirsText)) {
          conflicts.push({ bucket, sceneId: id, mine, theirs });
        }
      }
      if (write.order !== null && !write.preserve && JSON.stringify(originalOrder) !== JSON.stringify(write.order)) {
        if (joined && JSON.stringify(originalOrder) === JSON.stringify(orderBase)) {
          const list = all[bucket] ?? [], byId = new Map(list.map(scene => [scene.id, scene]));
          const requested = new Set(write.order);
          const next = [...write.order.flatMap(id => byId.has(id) ? [byId.get(id)!] : []), ...list.filter(scene => !requested.has(scene.id))];
          const candidate = { ...all, [bucket]: next };
          if (allowedChanges(all, candidate, undefined, true, true)) {
            if (!sameIds(list, next)) { all[bucket] = next; changed = true; }
          } else orderConflict = true;
        } else orderConflict = true;
      }
    }
    const entries: Entries = [[processedKey, { ...processed, [journal.id]: journal.createdAt + SCENE_UNLOAD_TTL }]];
    const notify = conflicts.length !== oldConflictCount;
    if (notify) entries.push([K_CONFLICTS, conflicts]);
    return { changed, entries, notify, unloadRecovery: true };
  }, undefined, false, undefined, journal.notebook);
  return { ok, orderConflict: ok && orderConflict };
}

/** 메인 창이 받았다 — 넘긴 연산은 이 창에서 더 쓰지 않는다. 표시는 연산마다 달려, 이미 출발한 실행의 재생도 건너뛴다(runStoreTx). */
export function markSceneWritesHanded(target?: SceneTarget, kind?: "ordinary" | "handover"): void {
  pending = pending.filter((op) => {
    if (kind === "ordinary" && op.handover || kind === "handover" && !op.handover) return true;
    if (op.confirmedOnly || (target && (!op.touches.length || !op.touches.every(item => sceneTargetKey(item) === sceneTargetKey(target))))) return true;
    op.handed = true;
    op.durable?.splice(0).forEach((fn) => fn(false));
    return false;
  });
}

// ── 시험 전용 ────────────────────────────────────────────────────────────────
// 저장 실패(용량 초과·접근 차단)와 느린 저장소를 만들어 낸다. 제품 경로에는 영향이 없다.
let failWritesForTest = false;
let abortWritesForTest = false;
let delayWritesForTest = 0;
let lastWriteForTest: { puts: string[]; deletes: string[] } = { puts: [], deletes: [] };
export function failSceneStoreWritesForTest(on: boolean): void {
  failWritesForTest = on;
}
/** 쓰기 요청을 낸 **뒤에** 트랜잭션을 중단시킨다 — 씬·순서·버전이 반쯤 남지 않는지(원자성) 본다. */
export function abortSceneStoreWritesForTest(on: boolean): void {
  abortWritesForTest = on;
}
export function delaySceneStoreWritesForTest(ms: number): void {
  delayWritesForTest = ms;
}
/** 마지막 저장이 **무엇을 썼나**(씬별 키). 편집 한 번이 그 씬만 쓰는지 본다. */
export function lastSceneStoreWriteForTest(): { scenes: string[]; orders: string[]; deleted: string[] } {
  const kindOf = (key: string) => (JSON.parse(key) as string[])[0];
  const label = (key: string) => (JSON.parse(key) as string[]).slice(1).join("/");
  return {
    scenes: lastWriteForTest.puts.filter((key) => kindOf(key) === "s").map(label),
    orders: lastWriteForTest.puts.filter((key) => kindOf(key) === "o").map(label),
    deleted: lastWriteForTest.deletes.map(label),
  };
}
/** 시험 전용 — 옛 배치(씬 전체가 한 키)로 저장된 상태를 만든다. 메모리 대체 저장소에서만. */
export function seedLegacyLayoutForTest(scenes: ScenesByProject, meta: Record<string, unknown> = {}): void {
  memory = new Map<string, unknown>([[K_LEGACY_SCENES, cloneStored(scenes)], [K_VERSION, 1], ...Object.entries(meta)]);
}
/**
 * 시험 전용 — **연결이 끊긴 사이 저장소가 통째로 바뀐** 상황을 만든다(사이트 데이터가 지워진 뒤 다른 창이 새로
 * 초기화한 저장소 등). scenes 가 null 이면 초기화조차 안 된 빈 저장소다. 메모리 대체 저장소에서만.
 */
export function replaceSceneStoreForTest(scenes: ScenesByProject | null, version = 1): void {
  const next = new Map<string, unknown>();
  if (scenes) {
    next.set(K_LAYOUT, 2);
    next.set(K_VERSION, version);
    for (const [key, value] of diffScenes({}, scenes).puts) next.set(key, cloneStored(value));
  }
  memory = next;
  baselineStale = true; // 진짜 연결이 끊겼다 다시 이어질 때(openDb 의 drop·ensureDb)와 같게
}
/** 시험 전용 — 저장소에 실제로 든 키(메모리 대체). */
export function sceneStoreKeysForTest(): string[] {
  return [...(memory?.keys() ?? [])];
}

/**
 * 시험 전용 — **다른 창이 쓴 것처럼** 저장소 내용을 바꾼다(이 창의 화면 값·확정본은 모른 채로 둔다).
 * 메모리 대체 저장소에서만 동작한다. 실제 두 창의 동작은 frontend/measure 의 브라우저 실측이 본다.
 */
export function writeSceneStoreAsOtherWindowForTest(mutate: (all: ScenesByProject) => void): void {
  if (!memory) throw new Error("memory scene store only");
  const before = assembleScenes(sceneEntries(memory));
  const after: ScenesByProject = { ...before };
  mutate(after);
  const write = diffScenes(before, after);
  for (const [key, value] of write.puts) memory.set(key, cloneStored(value));
  for (const key of write.deletes) memory.delete(key);
  memory.set(K_VERSION, ((memory.get(K_VERSION) as number | undefined) ?? 0) + 1);
}

/** 시험 전용 — 다른 창이 썼다는 알림(BroadcastChannel)을 받은 것처럼 저장소를 다시 읽는다(위의 쓰기와 짝). */
export function refreshSceneStoreForTest(): Promise<boolean> {
  return refreshFromStore();
}

/** 시험·실측용 — 저장소 전체를 갈아 끼우고 **확정을 기다린다**. */
export async function writeScenesStore(next: ScenesByProject): Promise<boolean> {
  const snapshot = structuredClone(next);
  const { value, confirmed: done } = captureSceneOps(() =>
    applySceneOp<null>((all) => {
      for (const key of Object.keys(all)) delete all[key];
      Object.assign(all, snapshot);
      return { write: true, value: null };
    }),
  );
  return value.ok && (await done);
}

/** 접수된 연산이 모두 확정될 때까지 기다린다(시험용). 실패 중이면 false. */
export async function settleSceneStoreForTest(): Promise<boolean> {
  if (pending.length) await runStoreTx();
  await txQueue;
  return pending.length === 0;
}

/** 옛 비동기 실행을 실패·종료시킨 뒤 저장 자료만 보존해 새 문서를 흉내 낸다. */
export async function reloadSceneStoreForTest(saved?: Map<string, unknown>): Promise<Map<string, unknown>> {
  failWritesForTest = true;
  await settleSceneStoreForTest();
  const stored = saved ?? memory;
  if (!stored) throw new Error("memory scene store only");
  resetSceneStoreForTest();
  memory = stored;
  return stored;
}

/** 시험 전용 — 모듈 상태를 비운다. */
export function resetSceneStoreForTest(): void {
  notebookWriteHolds.clear();
  leaseGenerations = {};
  channel?.close();
  channel = null;
  externalSubs.clear();
  staleSubs.clear();
  externalReadFailed = false;
  resetMetaRecovery();
  db?.close();
  db = null;
  memory = null;
  ready = false;
  confirmed = {};
  confirmedNotebookMeta = null;
  confirmedVersion = 0;
  baselineStale = false;
  working = {};
  pending = [];
  conflictList = [];
  captureStack = [];
  captureFailed = [];
  flushScheduled = false;
  plainFlushWaiting = false;
  txStartsForTest = 0;
  if (retryTimer !== undefined) clearTimeout(retryTimer);
  retryTimer = undefined;
  retryDelayMs = RETRY_MIN_MS;
  txQueue = Promise.resolve();
  failWritesForTest = false;
  abortWritesForTest = false;
  delayWritesForTest = 0;
  lastWriteForTest = { puts: [], deletes: [] };
}
