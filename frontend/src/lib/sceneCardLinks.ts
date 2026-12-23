// 캔버스 카드 소속 DB 기록 — "이 카드에 이 생성물이 담겨 있다"를 로컬 DB(내 PC)에 남긴다.
//
// 왜 씬 백업(sceneBackup.ts)으로 부족한가: 그쪽은 씬을 통째로 덮어쓰는 미러라 늦게 저장한
// 브라우저가 이긴다. 실측(2026-08-18) 결과 카드-생성물 57건 중 서버가 기억하는 건 1건뿐이라,
// 브라우저 캐시가 날아가면 나머지 56건은 어느 카드 것이었는지 알 방법이 없었다.
//
// 계약:
//  · 자동으로 보내는 건 **추가뿐**. 화면에서 사라졌다고 제거를 보내지 않는다 — 다른 브라우저가
//    방금 담은 것을 이 브라우저의 낡은 목록이 지워버리는 사고가 난다.
//  · 제거는 사용자가 실제로 비운 순간에만 명시적으로(markRemoved) — 현재는 comfy 워크플로 교체.
//  · known 은 서버가 이미 아는 소속. **뺀 표시가 된 것도 known 에 넣는다** — 안 그러면 백필이
//    그걸 다시 담아 되살린다.
//  · 계정 전환 레이스: 모든 await 뒤 scope 재검사(sceneBackup 과 같은 규칙).
//  · 팀 서버로 가지 않는다 — 개인 편집물(백엔드 _proxy._LOCAL_PREFIXES '/api/scenes').
import { getAccountNamespace } from "./accountScope";
import { EXPECT_ACCOUNT_HEADER, hubHasFeature } from "./hubFeatures";
import { notebookRestoreGeneration, mirrorSceneGenerations, SCENE_WRITER_FEATURE, validRestoreGeneration } from "./sceneNotebook";
import { newSceneIntentId } from "./sceneStore";
import { jsonFetch } from "./http";
import { listPersistedScenes, subscribeScenesPersisted, variantIds } from "./scenes";

const API = "/api/scenes/cards";
const DEBOUNCE_MS = 2000;
const RETRY_MS = 30_000;
const REFRESH_MS = 30_000; // 다른 브라우저 변경을 새로고침 없이 가져오는 상한
const MAX_PER_REQUEST = 2000; // 서버 상한(repo/scene_cards MAX_SCENE_CARD_LINKS — added·backfill·explicit·removed 합산). send 가 합계로 나눈다

export interface CardLink {
  scene_id: string;
  card_id: string;
  generation_id: string;
  removed_at?: string | null;
  restore_generation?: string;
  intent_id?: string;
}

const ns = getAccountNamespace;
const keyOf = (l: { scene_id: string; card_id: string; generation_id: string }) =>
  `${l.scene_id}|${l.card_id}|${l.generation_id}`;

// ── 상태 (전부 '현재 scope' 소유 — scope 바뀌면 폐기) ─────────────────
let curScope: string | null = null;
let revision: string | undefined;
let known: Set<string> | null = null; // 서버가 아는 소속(뺀 표시 포함). null = 아직 못 읽음
let serverLinks: CardLink[] = []; // 마지막으로 읽은 서버 소속 — 2단계(합치기)가 읽는다
let loadPromise: Promise<boolean> | null = null;
let timer: ReturnType<typeof setTimeout> | null = null;
let retryTimer: ReturnType<typeof setTimeout> | null = null;
let refreshTimer: ReturnType<typeof setTimeout> | null = null;
let pushing = false;
let rerun = false;
let pendingRemovals: CardLink[] = [];
// 명시적 부활 의도(undo 로 복원 등) — 제거처럼 localStorage 에 영속시켜 오프라인·재시작에도
// 안 잃는다. 서버 tombstone 을 해제할 수 있는 건 이 명시 의도뿐이다(자동 백필은 못 한다).
let pendingRevives: CardLink[] = [];
// 제거·부활 의도가 바뀔 때마다 +1 — 그보다 먼저 시작된 GET 응답은 낡은 것이므로 폐기하고
// 다시 읽는다(제거 직후 도착한 옛 응답이 지운 생성물을 화면에 되살리던 레이스 — 합의 C-3a).
let mutationEpoch = 0;
let loadedGeneration: string | null = null;
function sceneGenerationSnapshot(): (id: string) => string | null {
  if (hubHasFeature(SCENE_WRITER_FEATURE)) {
    const generation = notebookRestoreGeneration(ns());
    return () => generation;
  }
  const generations = mirrorSceneGenerations();
  return (id) => generations.get(id) ?? null;
}
const recoveryKey = (scope: string) => `mvhub.cardRecovery:${scope}`;
const recoverySubs = new Set<() => void>();
function notifyCardRecovery() {
  recoverySubs.forEach((fn) => { try { fn(); } catch { /* 구독 오류가 저장 결과를 바꾸지 않는다. */ } });
}
export function subscribeCardRecovery(fn: () => void): () => void {
  recoverySubs.add(fn);
  return () => { recoverySubs.delete(fn); };
}
interface CardRecovery { generation: string; candidates: { removals: CardLink[]; revives: CardLink[]; backfill: CardLink[] }[] }
export function readCardRecovery(): CardRecovery | null {
  const raw = localStorage.getItem(recoveryKey(ns()));
  if (!raw) return null;
  const value = JSON.parse(raw) as CardRecovery;
  if (!validRestoreGeneration(value.generation) || !Array.isArray(value.candidates)) throw new Error("invalid_card_recovery");
  return value;
}
function prepareGeneration(scope: string, generation: string, serverItems: CardLink[]) {
  if (ns() !== scope || !validRestoreGeneration(generation)) throw new Error("invalid_card_generation");
  const prior = readCardRecovery(), removals = readIntentList(pendingKey(scope), true), revives = readIntentList(revivesKey(scope), true);
  const stale = (link: CardLink) => link.restore_generation !== generation || !link.intent_id;
  const present = prior?.generation === generation ? null : new Set(serverItems.map(keyOf));
  const candidate = { removals: removals.filter(stale), revives: revives.filter(stale),
    backfill: !present ? [] : localCardLinks().filter((link) => !present.has(keyOf(link))) };
  if (prior?.generation !== generation || candidate.removals.length || candidate.revives.length) {
    const candidates = [...(prior?.candidates ?? [])];
    if (candidate.removals.length || candidate.revives.length || candidate.backfill.length) candidates.push(candidate);
    const archived = JSON.stringify({ generation, candidates } satisfies CardRecovery);
    localStorage.setItem(recoveryKey(scope), archived);
    let saved: string | null;
    try { saved = localStorage.getItem(recoveryKey(scope)); }
    catch (error) { notifyCardRecovery(); throw error; }
    if (saved !== archived) { notifyCardRecovery(); throw new Error("card_recovery_write_failed"); }
    try {
      localStorage.setItem(pendingKey(scope), JSON.stringify(removals.filter((link) => !stale(link))));
      localStorage.setItem(revivesKey(scope), JSON.stringify(revives.filter((link) => !stale(link))));
      unsavedIntents.delete(pendingKey(scope)); unsavedIntents.delete(revivesKey(scope));
    } finally { notifyCardRecovery(); }
  }
  pendingRemovals = removals.filter((link) => !stale(link)); pendingRevives = revives.filter((link) => !stale(link));
  loadedGeneration = generation;
}

const pendingKey = (scope: string) => `ch.sceneCardRemovals.v1.${encodeURIComponent(scope)}`;
const revivesKey = (scope: string) => `ch.sceneCardRevives.v1.${encodeURIComponent(scope)}`;
const unsavedIntents = new Map<string, CardLink[]>();

function readIntentList(storageKey: string, strict = false): CardLink[] {
  try {
    const raw = JSON.parse(localStorage.getItem(storageKey) || "[]");
    if (!Array.isArray(raw)) { if (strict) throw new Error("invalid_card_queue"); return []; }
    const dedup = new Map<string, CardLink>();
    for (const item of raw) {
      if (!item || typeof item !== "object") { if (strict) throw new Error("invalid_card_intent"); continue; }
      const link = item as Partial<CardLink>;
      if (!link.scene_id || !link.card_id || !link.generation_id) { if (strict) throw new Error("invalid_card_intent"); continue; }
      const clean = {
        scene_id: String(link.scene_id),
        card_id: String(link.card_id),
        generation_id: String(link.generation_id),
        restore_generation: link.restore_generation, intent_id: link.intent_id,
      };
      dedup.set(keyOf(clean), clean);
    }
    for (const link of unsavedIntents.get(storageKey) ?? []) dedup.set(keyOf(link), link);
    return [...dedup.values()];
  } catch (error) {
    if (strict) throw error;
    return [];
  }
}

function writeIntentList(storageKey: string, links: CardLink[]): void {
  try {
    if (links.length) localStorage.setItem(storageKey, JSON.stringify(links));
    else localStorage.removeItem(storageKey);
    unsavedIntents.delete(storageKey);
  } catch {
    // 저장공간이 막힌 환경도 현재 세션 메모리 대기열로는 계속 재시도한다.
    unsavedIntents.set(storageKey, links);
  }
}

const readPending = (scope: string) => readIntentList(pendingKey(scope));
const readRevives = (scope: string) => readIntentList(revivesKey(scope));

function enqueueRemovals(scope: string, links: CardLink[]): void {
  const merged = new Map(readPending(scope).map((link) => [keyOf(link), link]));
  const incoming = new Set(links.map(keyOf));
  const sceneGeneration = sceneGenerationSnapshot();
  for (const link of links) merged.set(keyOf(link), { ...link, restore_generation: sceneGeneration(link.scene_id) ?? undefined, intent_id: newSceneIntentId() });
  pendingRemovals = [...merged.values()];
  writeIntentList(pendingKey(scope), pendingRemovals);
  // 반대 의도 상쇄 — 같은 소속의 대기 중 부활은 이 제거가 대체한다(마지막 의도가 이긴다).
  pendingRevives = readRevives(scope).filter((link) => !incoming.has(keyOf(link)));
  writeIntentList(revivesKey(scope), pendingRevives);
  mutationEpoch += 1;
}

function enqueueRevives(scope: string, links: CardLink[]): void {
  const merged = new Map(readRevives(scope).map((link) => [keyOf(link), link]));
  const incoming = new Set(links.map(keyOf));
  const sceneGeneration = sceneGenerationSnapshot();
  for (const link of links) merged.set(keyOf(link), { ...link, restore_generation: sceneGeneration(link.scene_id) ?? undefined, intent_id: newSceneIntentId() });
  pendingRevives = [...merged.values()];
  writeIntentList(revivesKey(scope), pendingRevives);
  pendingRemovals = readPending(scope).filter((link) => !incoming.has(keyOf(link)));
  writeIntentList(pendingKey(scope), pendingRemovals);
  mutationEpoch += 1;
}

function clearSentRemovals(scope: string, links: CardLink[]): void {
  const sent = new Set(links.map((link) => JSON.stringify([keyOf(link), link.intent_id])));
  const remaining = readPending(scope).filter((link) => !sent.has(JSON.stringify([keyOf(link), link.intent_id])));
  writeIntentList(pendingKey(scope), remaining);
  if (curScope === scope) pendingRemovals = remaining;
}

function clearSentRevives(scope: string, links: CardLink[]): void {
  const sent = new Set(links.map((link) => JSON.stringify([keyOf(link), link.intent_id])));
  const remaining = readRevives(scope).filter((link) => !sent.has(JSON.stringify([keyOf(link), link.intent_id])));
  writeIntentList(revivesKey(scope), remaining);
  if (curScope === scope) pendingRevives = remaining;
}

function applyRemovedToLoadedState(links: CardLink[]): void {
  const removedKeys = new Set(links.map(keyOf));
  const removedAt = new Date().toISOString();
  for (const link of links) known?.add(keyOf(link));
  serverLinks = serverLinks.map((link) =>
    removedKeys.has(keyOf(link)) ? { ...link, removed_at: removedAt } : link,
  );
  const present = new Set(serverLinks.map(keyOf));
  for (const link of links) {
    if (!present.has(keyOf(link))) serverLinks.push({ ...link, removed_at: removedAt });
  }
}

function applyRevivedToLoadedState(links: CardLink[]): void {
  const revivedKeys = new Set(links.map(keyOf));
  for (const link of links) known?.add(keyOf(link));
  serverLinks = serverLinks.map((link) =>
    revivedKeys.has(keyOf(link)) && link.removed_at ? { ...link, removed_at: null } : link,
  );
  const present = new Set(serverLinks.map(keyOf));
  for (const link of links) {
    if (!present.has(keyOf(link))) serverLinks.push({ ...link });
  }
}

/**
 * 서버 목록 위에 '아직 서버에 못 보낸 내 의도'(제거·부활)를 덧입힌다 — 네트워크 순서와 무관하게
 * 이 브라우저의 마지막 조작이 화면 병합에 항상 반영되게(합의 C-3a·B).
 */
function overlayPendingIntents(items: CardLink[]): CardLink[] {
  if (!pendingRemovals.length && !pendingRevives.length) return items;
  const removedK = new Set(pendingRemovals.map(keyOf));
  const revivedK = new Set(pendingRevives.map(keyOf));
  const stamp = new Date().toISOString();
  const out = items.map((link) => {
    const k = keyOf(link);
    if (removedK.has(k) && !link.removed_at) return { ...link, removed_at: stamp };
    if (revivedK.has(k) && link.removed_at) return { ...link, removed_at: null };
    return link;
  });
  const present = new Set(items.map(keyOf));
  for (const link of pendingRemovals) {
    if (!present.has(keyOf(link))) out.push({ ...link, removed_at: stamp });
  }
  return out;
}

function enterScope(): string {
  const s = ns();
  if (curScope !== s) {
    curScope = s;
    revision = undefined;
    mutationEpoch++;
    known = null;
    loadedGeneration = null;
    serverLinks = [];
    loadPromise = null;
    rerun = false;
    pendingRemovals = readPending(s);
    pendingRevives = readRevives(s);
    if (timer) clearTimeout(timer);
    timer = null;
    if (retryTimer) clearTimeout(retryTimer);
    retryTimer = null;
  }
  return s;
}

/** 지금 브라우저에 있는 씬 전체의 카드 소속. 생성 카드·comfy 카드 모두(결과가 쌓이는 카드). */
export function localCardLinks(): CardLink[] {
  const out: CardLink[] = [];
  // ★확정본만 올린다 — 미러는 화면에 보인다는 이유로 바깥 상태를 확정하지 않는다.
  for (const scene of listPersistedScenes(null)) {
    for (const card of scene.cards || []) {
      for (const gid of variantIds(card)) {
        if (gid) out.push({ scene_id: scene.id, card_id: card.id, generation_id: gid });
      }
    }
  }
  return out;
}

/** 최초 서버 소속 읽기(실패 시 다음 기회에 재시도). 성공하면 known 을 채운다. */
function ensureLoaded(scope: string): Promise<boolean> {
  return load(scope, false);
}

function sameLinks(a: CardLink[], b: CardLink[]): boolean {
  if (a.length !== b.length) return false;
  return a.every((link, index) => {
    const other = b[index];
    return link.scene_id === other.scene_id && link.card_id === other.card_id &&
      link.generation_id === other.generation_id && (link.removed_at || null) === (other.removed_at || null);
  });
}

function reloadAfterMutation(scope: string): void {
  setTimeout(() => {
    if (ns() !== scope) return;
    void load(scope, true).then((ok) => {
      if (!ok || ns() !== scope || (!pendingRemovals.length && !pendingRevives.length)) return;
      if (retryTimer) clearTimeout(retryTimer);
      retryTimer = null;
      void pushNew();
    }, () => {});
  }, 0);
}

/**
 * 서버 소속 읽기. 최초 백필은 캐시를 쓰고, 화면 복귀·주기 갱신은 force=true 로 다시 읽는다.
 * 진행 중인 GET은 공유해 느린 서버에서 중복 요청이 쌓이지 않게 한다.
 */
function load(scope: string, force: boolean): Promise<boolean> {
  if (!force && known !== null) return Promise.resolve(true);
  if (loadPromise) return loadPromise;
  const p = (async () => {
    const epochAtStart = mutationEpoch;
    const notebookGenerationAtStart = notebookRestoreGeneration(scope);
    type Response = { restore_generation: string; revision?: string; items?: CardLink[]; unchanged?: boolean };
    const stale = () => epochAtStart !== mutationEpoch || notebookGenerationAtStart !== notebookRestoreGeneration(scope);
    let items: CardLink[];
    let nextRevision: string | undefined;
    try {
      let token = revision;
      for (let attempt = 0; ; attempt++) {
        const headers: Record<string, string> = { [EXPECT_ACCOUNT_HEADER]: scope };
        if (token) headers["X-MVHub-Card-Revision"] = token;
        const r = await jsonFetch<Response>(API, { headers });
        if (ns() !== scope || curScope !== scope) return false;
        if (stale()) {
          reloadAfterMutation(scope);
          return false;
        }
        if (r.unchanged) {
          if (token && token === revision && token === r.revision && known && loadedGeneration &&
              loadedGeneration === r.restore_generation) {
            // 다른 탭이 보류 의도나 복구 기록만 바꿨을 수도 있다.
            prepareGeneration(scope, loadedGeneration, serverLinks);
            if (stale() && ns() === scope) reloadAfterMutation(scope);
            return ns() === scope && !stale();
          }
          revision = token = undefined;
          if (attempt) return false;
          continue;
        }
        if (!Array.isArray(r.items)) return false;
        items = r.items;
        prepareGeneration(scope, r.restore_generation, items);
        nextRevision = r.revision;
        break;
      }
    } catch {
      return false; // 오프라인·미로그인(401)·구백엔드 — 판정 미상. known 을 비워두면 백필이 안 돈다
    }
    if (ns() !== scope) return false; // 복구 알림 구독자가 계정을 바꿨을 수도 있다.
    if (stale()) {
      reloadAfterMutation(scope);
      return false;
    }
    const changed = !sameLinks(serverLinks, items);
    serverLinks = items;
    revision = nextRevision;
    known = new Set(items.map(keyOf)); // ★뺀 표시가 된 것도 넣는다(백필이 되살리지 않게)
    if (changed) loadedSubs.forEach((fn) => fn()); // 화면이 합치기를 돌리게
    return true;
  })();
  loadPromise = p;
  const clearLoad = () => {
    if (loadPromise === p) loadPromise = null;
  };
  void p.then(clearLoad, clearLoad);
  return p;
}

/** 다른 브라우저에서 바뀐 카드 소속을 명시적으로 다시 읽는다. */
export function refreshSceneCardLinks(): Promise<boolean> {
  const scope = enterScope();
  return load(scope, true);
}

/** 마지막으로 읽은 서버 소속 + 아직 못 보낸 내 의도(제거·부활) 오버레이(합치기용). */
export function serverCardLinks(sceneId?: string): CardLink[] {
  if (curScope !== ns()) return [];
  const sceneGeneration = sceneGenerationSnapshot();
  const adjusted = overlayPendingIntents(serverLinks).filter((link) => loadedGeneration !== null && sceneGeneration(link.scene_id) === loadedGeneration);
  return sceneId ? adjusted.filter((l) => l.scene_id === sceneId) : adjusted;
}

// 서버 소속을 처음 읽었을 때 알림 — 화면(useSceneCoordination)이 그때 합치기를 돌린다.
const loadedSubs = new Set<() => void>();
export function subscribeCardLinksLoaded(fn: () => void): () => void {
  loadedSubs.add(fn);
  return () => loadedSubs.delete(fn);
}

/**
 * 서버가 아는 소속을 씬에 합친다 — 다른 브라우저에서 담은 결과가 이 브라우저에도 보이게.
 *
 *   카드의 생성물 = (로컬에 있는 것 ∪ 서버에 있는 것) − (서버가 뺐다고 한 것)
 *
 * 바뀐 게 없으면 null 을 돌려준다(그대로 저장하면 저장→알림→합치기 고리가 돈다).
 * 서버에만 있는 카드 번호는 무시한다 — 카드 자체(위치·크기)는 씬이 소유하므로 여기서 못 만든다.
 * 변경 없으면 원본 배열·객체를 그대로 재사용한다(React 참조 비교로 불필요한 재렌더 방지).
 */
export function mergeCardLinksIntoScenes<
  S extends { id: string; cards: { id: string; kind: string; genId?: string | null; genIds?: string[]; comfyCfg?: { outputs?: { saved_generation_id?: string }[] } }[] },
>(scenes: S[], links: CardLink[]): S[] | null {
  if (!links.length) return null;
  const byCard = new Map<string, CardLink[]>();
  for (const link of links) {
    const key = `${link.scene_id}|${link.card_id}`;
    const list = byCard.get(key);
    if (list) list.push(link);
    else byCard.set(key, [link]);
  }
  let touched = false;
  const next = scenes.map((scene) => {
    let sceneTouched = false;
    const cards = scene.cards.map((card) => {
      // 결과가 쌓이는 카드만 — 다른 종류에 소속이 끼면 화면 규칙이 깨진다.
      if (card.kind !== "generation" && card.kind !== "comfy" && card.kind !== "kt") return card;
      const mine = byCard.get(`${scene.id}|${card.id}`);
      if (!mine?.length) return card;
      const removed = new Set(mine.filter((l) => l.removed_at).map((l) => l.generation_id));
      const local = variantIds(card);
      const merged = local.filter((id) => !removed.has(id));
      for (const link of mine) {
        if (!link.removed_at && !merged.includes(link.generation_id)) merged.push(link.generation_id);
      }
      const sameOrder =
        merged.length === local.length && merged.every((id, i) => id === local[i]);
      // 저장 뒤에도 주소가 남는 Comfy 출력 — 같이 떼지 않으면 지운 결과가 View·입력에 남는다(scenes.withoutVariants 와 같은 규칙)
      const outputs = card.comfyCfg?.outputs;
      const kept = outputs?.filter((output) => !output.saved_generation_id || !removed.has(output.saved_generation_id));
      const outputsGone = !!outputs && kept!.length !== outputs.length;
      if (sameOrder && !outputsGone) return card;
      sceneTouched = true;
      // 대표가 빠졌으면 남은 것 중 마지막(가장 최근에 담긴 것)으로 — 빈 카드로 보이지 않게.
      const genId =
        card.genId && !removed.has(card.genId) ? card.genId : merged[merged.length - 1] ?? null;
      return { ...card, genIds: merged, genId, ...(outputsGone ? { comfyCfg: { ...card.comfyCfg, outputs: kept } } : {}) };
    });
    if (!sceneTouched) return scene;
    touched = true;
    return { ...scene, cards };
  });
  return touched ? next : null;
}

// 전송 계약(합의 B): backfill=자동 스캔(서버 tombstone 을 절대 해제하지 않음, INSERT OR IGNORE),
// explicit=사용자 의도(undo 부활 등 — tombstone 해제 허용), removed=제거 표시.
async function send(
  scope: string,
  backfill: CardLink[],
  explicit: CardLink[],
  removed: CardLink[],
): Promise<void> {
  const strip = (l: CardLink) => ({
    scene_id: l.scene_id,
    card_id: l.card_id,
    generation_id: l.generation_id,
  });
  // 한 요청의 합계로 나눈다 — 서버는 added(+backfill)·explicit·removed 를 **합쳐** 상한을 보고, explicit 은 구서버 호환으로 added 에 한 번
  //  더 싣는다(아래). 목록마다 1000씩 따로 자르면 되살리기 1000 + 그 사본 1000 + 빼기 1 = 2001 로 거절되고, 실패는 대기열을 그대로 두어
  //  같은 요청을 끝없이 다시 보냈다(Codex 43회차 리뷰 — 파일로 되살린 씬은 한꺼번에 많이 되살린다). 빼기·되살리기(사용자 의도)가 먼저다.
  let chunk = { backfill: [] as CardLink[], explicit: [] as CardLink[], removed: [] as CardLink[] };
  let used = 0;
  const flush = async () => {
    if (!used) return;
    const explicitChunk = chunk.explicit.map(strip);
    const body = {
      backfill: chunk.backfill.map(strip),
      explicit: explicitChunk,
      // 구서버 호환(검증 P2): 새 필드를 모르는 구서버는 added 만 반영한다. explicit 의
      // 의미(=tombstone 해제 upsert)는 구서버의 added 처리와 동일하므로 중복 전송이 안전하다.
      // backfill 은 구서버 added 로 보내면 안 된다(그쪽 upsert 가 남의 제거를 되살리는 원래 버그).
      added: explicitChunk,
      removed: chunk.removed.map(strip),
    };
    chunk = { backfill: [], explicit: [], removed: [] };
    used = 0;
    // 409(그사이 계정 바뀜)는 다른 실패처럼 대기열을 그대로 두고 재시도한다
    const generation = loadedGeneration;
    const sceneGeneration = sceneGenerationSnapshot();
    if (!validRestoreGeneration(generation) || ns() !== scope || [...body.backfill, ...body.explicit, ...body.removed].some((link) => sceneGeneration(link.scene_id) !== generation)) throw new Error("card_generation_changed");
    const reply = await jsonFetch<{ restore_generation: string }>(API, { method: "PUT", headers: { [EXPECT_ACCOUNT_HEADER]: scope }, body: JSON.stringify({ ...body, restore_generation: generation }) });
    if (ns() !== scope) throw new Error("account_changed");
    const confirmed = await jsonFetch<{ restore_generation: string }>(API, { headers: { [EXPECT_ACCOUNT_HEADER]: scope } });
    if (ns() !== scope || reply.restore_generation !== generation || confirmed.restore_generation !== generation || readCardRecovery()?.generation !== generation) {
      if (ns() === scope) { loadedGeneration = null; known = null; revision = undefined; }
      throw new Error("card_generation_changed");
    }
  };
  const items: [keyof typeof chunk, CardLink, number][] = [
    ...removed.map((l): [keyof typeof chunk, CardLink, number] => ["removed", l, 1]),
    ...explicit.map((l): [keyof typeof chunk, CardLink, number] => ["explicit", l, 2]),
    ...backfill.map((l): [keyof typeof chunk, CardLink, number] => ["backfill", l, 1]),
  ];
  for (const [kind, link, cost] of items) {
    if (used + cost > MAX_PER_REQUEST) await flush();
    chunk[kind].push(link);
    used += cost;
  }
  await flush();
}

/** 로컬에만 있는 소속을 서버로 올린다(=백필이자 평상시 기록). 추가만 보낸다. */
async function pushNew(): Promise<void> {
  if (pushing) {
    rerun = true;
    return;
  }
  pushing = true;
  try {
    const scope = enterScope();
    if (!(await load(scope, true)) || ns() !== scope) { scheduleRetry(); return; }
    // 사용자의 명시 의도(제거·부활)가 자동 백필보다 항상 먼저다. 실패하면 로컬 대기열을 지우지 않아
    // 온라인 복귀·앱 재시작 뒤에도 재시도된다. 추가와 같은 직렬화 안에서 보내 race로 되살아나지 않는다.
    let sceneGeneration = sceneGenerationSnapshot();
    const removals = pendingRemovals.filter((link) => link.restore_generation === loadedGeneration && sceneGeneration(link.scene_id) === loadedGeneration);
    const revives = pendingRevives.filter((link) => link.restore_generation === loadedGeneration && sceneGeneration(link.scene_id) === loadedGeneration);
    if (removals.length || revives.length) {
      try {
        await send(scope, [], revives, removals);
      } catch {
        scheduleRetry();
        return;
      }
      revision = undefined;
      mutationEpoch += 1; // 이 쓰기와 겹쳐 진행 중이던 GET 응답은 낡은 것 — 폐기 대상(합의 C-3a)
      clearSentRemovals(scope, removals);
      clearSentRevives(scope, revives);
      if (ns() !== scope) return;
      applyRemovedToLoadedState(removals);
      applyRevivedToLoadedState(revives);
    }
    if (!(await ensureLoaded(scope))) {
      scheduleRetry();
      return;
    }
    if (ns() !== scope || !known) return;
    // ensureLoaded가 직전에 받은 낡은 응답으로 known/serverLinks를 교체했더라도, 이번 요청에서 서버가
    // 수락한 제거·부활 의도를 다시 덮어씌운다. 그래야 바로 뒤의 자동 추가가 이를 무르지 않는다.
    if (removals.length) applyRemovedToLoadedState(removals);
    if (revives.length) applyRevivedToLoadedState(revives);
    sceneGeneration = sceneGenerationSnapshot();
    const held = new Set(readCardRecovery()?.candidates.flatMap((candidate) => candidate.backfill.map(keyOf)) ?? []);
    const fresh: CardLink[] = [];
    const seen = new Set<string>();
    for (const link of localCardLinks()) {
      if (!loadedGeneration || sceneGeneration(link.scene_id) !== loadedGeneration) continue;
      const k = keyOf(link);
      if (held.has(k)) continue;
      if (known.has(k) || seen.has(k)) continue;
      seen.add(k);
      fresh.push(link);
    }
    if (!fresh.length) return;
    try {
      await send(scope, fresh, [], []); // 자동 스캔은 backfill — 서버 tombstone 을 해제하지 못한다
    } catch {
      scheduleRetry(); // 서버 실패 — known 을 안 채우므로 다음 시도에 그대로 다시 올린다
      return;
    }
    if (ns() !== scope || !known) return;
    revision = undefined;
    mutationEpoch++;
    for (const link of fresh) {
      known.add(keyOf(link));
      serverLinks.push(link);
    }
  } finally {
    pushing = false;
    if (rerun) {
      rerun = false;
      schedule();
    }
  }
}

function scheduleRetry(): void {
  if (retryTimer) return;
  retryTimer = setTimeout(() => {
    retryTimer = null;
    void pushNew();
  }, RETRY_MS);
}

function schedule(): void {
  if (timer) clearTimeout(timer);
  timer = setTimeout(() => {
    timer = null;
    void pushNew();
  }, DEBOUNCE_MS);
}

/**
 * 카드에서 생성물을 뺐다 — 사용자가 실제로 비운 순간에만 부른다(comfy 워크플로 교체 등).
 * 화면에서 안 보인다고 부르면 안 된다: 다른 브라우저가 방금 담은 걸 지우게 된다.
 */
export async function markCardGenerationsRemoved(
  sceneId: string,
  cardId: string,
  generationIds: string[],
): Promise<void> {
  const links = generationIds
    .filter(Boolean)
    .map((generation_id) => ({ scene_id: sceneId, card_id: cardId, generation_id }));
  if (!links.length) return;
  const scope = enterScope();
  enqueueRemovals(scope, links); // 네트워크보다 먼저 기록 — 실패·재시작에도 제거 의도를 잃지 않는다.
  await pushNew();
}

/**
 * 카드의 생성물 소속을 명시적으로 되살린다 — undo 로 제거를 되돌린 순간에만 부른다.
 * 자동 백필과 달리 서버의 '뺐음' 표시를 해제할 수 있다(사용자 의도이므로).
 * 네트워크보다 먼저 영속 기록 — 그 즉시 serverCardLinks() 오버레이가 tombstone 을 가려,
 * 복원 직후의 병합이 방금 살린 결과를 도로 지우지 않는다(합의 B).
 */
export function reviveCardGenerations(
  sceneId: string,
  cardId: string,
  generationIds: string[],
): void {
  const links = generationIds
    .filter(Boolean)
    .map((generation_id) => ({ scene_id: sceneId, card_id: cardId, generation_id }));
  if (!links.length) return;
  const scope = enterScope();
  enqueueRevives(scope, links);
  void pushNew();
}

/**
 * 가져오기를 시작한 계정(지금 계정이 아닐 수 있다)의 카드 소속 되살리기를 그 계정 대기열에 넣는다 — 로컬 저장 뒤 계정이 바뀐 경우
 * (sceneArchive.importSceneArchiveText, docs/status/공책첫전환복구동선_2026-11-15.md). 세대는 가져오기를 시작할 때 그 계정에서 읽은 값이다.
 * 같은 소속의 제거 대기는 enqueueRevives 처럼 상쇄한다. 그 계정이 다시 활성일 때 기존 전송 계기에서 보낸다(pushNew 는 보내기 전 저장소를 다시 읽는다).
 */
export function queueCardRevivesFor(scope: string, restoreGeneration: string | null, links: Array<{ scene_id: string; card_id: string; generation_id: string }>): void {
  if (!links.length) return;
  if (scope === ns()) { enqueueRevives(enterScope(), links); void pushNew(); return; }
  const incoming = new Set(links.map(keyOf));
  const revives = new Map(readRevives(scope).map((link) => [keyOf(link), link]));
  for (const link of links) revives.set(keyOf(link), { ...link, restore_generation: restoreGeneration ?? undefined, intent_id: newSceneIntentId() });
  const nextRevives = [...revives.values()];
  const nextRemovals = readPending(scope).filter((link) => !incoming.has(keyOf(link)));
  writeIntentList(revivesKey(scope), nextRevives);
  writeIntentList(pendingKey(scope), nextRemovals);
  // 계정이 바뀐 직후 아직 enterScope 전이면 모듈 메모리가 그 계정 것이다 — 낡은 제거 대기를 남기지 않게 같이 맞춘다
  if (curScope === scope) { pendingRevives = nextRevives; pendingRemovals = nextRemovals; mutationEpoch += 1; }
}

function scheduleRefresh(): void {
  if (refreshTimer) clearTimeout(refreshTimer);
  refreshTimer = null;
  if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
  refreshTimer = setTimeout(() => {
    refreshTimer = null;
    const hidden = typeof document !== "undefined" && document.visibilityState === "hidden";
    const refresh = hidden ? Promise.resolve(false) : refreshSceneCardLinks();
    void refresh.then(scheduleRefresh, scheduleRefresh);
  }, REFRESH_MS);
}

function refreshOnReturn(): void {
  const hidden = typeof document !== "undefined" && document.visibilityState === "hidden";
  scheduleRefresh();
  if (!hidden) { // 복귀 직후 읽었으면 다음 주기는 지금부터 30초 뒤 — 연속 GET 방지
    void refreshSceneCardLinks().catch(() => false);
  }
}

/** 부팅 배선 — useSceneCoordination 이 마운트마다 호출(내부는 scope 당 1회). */
let installed = false;
export function initSceneCardLinks(): void {
  if (!installed) {
    installed = true;
    // 이 창의 카메라만 바꾼 확정은 카드-생성물 연결을 바꾸지 않는다 — 훑기를 예약하지 않는다(E4: 저장 2초 뒤 훑기가 다음 조작에 떨어졌다).
    //  이미 걸린 예약·재시도·제거/되살리기 전송은 그대로.
    subscribeScenesPersisted(({ cameraOnly }) => { if (!cameraOnly) schedule(); });
    window.addEventListener("online", () => {
      scheduleRefresh();
      void refreshSceneCardLinks().then(pushNew, pushNew);
    });
    window.addEventListener("focus", refreshOnReturn);
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", refreshOnReturn);
    }
    scheduleRefresh();
  }
  enterScope();
  schedule(); // 초기 백필 — 서버에 없는 소속을 한 번 올린다(멱등이라 매번 돌아도 무해)
}
