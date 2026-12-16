// 캔버스 카드 소속 기록 — 안전 불변식 고정.
//  핵심 두 가지:
//   ① 화면에서 사라진 소속을 자동으로 지우지 않는다(다른 브라우저가 방금 담은 걸 죽이는 사고).
//   ② 서버가 '뺐음'으로 표시한 소속을 백필이 되살리지 않는다.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { performance } from "node:perf_hooks";

// vitest node 환경 스텁 — localStorage + window(online 리스너용). sceneBackup.test.ts 와 동일.
const mem = new Map<string, string>();
(globalThis as Record<string, unknown>).localStorage = {
  getItem: (k: string) => (mem.has(k) ? mem.get(k)! : null),
  setItem: (k: string, v: string) => void mem.set(k, String(v)),
  removeItem: (k: string) => void mem.delete(k),
  clear: () => void mem.clear(),
  key: (i: number) => [...mem.keys()][i] ?? null,
  get length() {
    return mem.size;
  },
};
(globalThis as Record<string, unknown>).window = globalThis;
if (!(globalThis as Record<string, unknown>).addEventListener) {
  (globalThis as Record<string, unknown>).addEventListener = () => {};
}

type Call = { url: string; init?: RequestInit };
let calls: Call[] = [];
let adopted = true;
let getLinks: () => Promise<{ items?: unknown[]; restore_generation?: string; revision?: string; unchanged?: boolean }>;
let getBook: (() => Promise<unknown>) | null = null;
let putFails = false;
let putError: Error | null = null; // 허브가 돌려준 오류 그대로(예: 제품의 HttpError 409)
vi.mock("../src/lib/http", () => ({
  jsonFetch: async (url: string, init?: RequestInit) => {
    calls.push({ url, init });
    if (url === "/api/scenes/notebook?project_id=") {
      if (!getBook) throw new Error("unexpected notebook request");
      return getBook();
    }
    if (init?.method === "PUT") {
      if (putError) return Promise.reject(putError);
      if (putFails) return Promise.reject(new Error("offline"));
      // 서버(repo/scene_cards)처럼 한 요청의 added(+backfill)·explicit·removed 합계 2000 을 넘으면 거절한다
      const body = JSON.parse(String(init.body));
      const total = new Set([...(body.added || []), ...(body.backfill || [])].map((l: object) => JSON.stringify(l))).size
        + (body.explicit || []).length + (body.removed || []).length;
      return total > 2000 ? Promise.reject(new Error("422 한 요청 상한 초과")) : Promise.resolve({ ok: true, restore_generation: body.restore_generation });
    }
    return { restore_generation: "restore-1", ...await getLinks() };
  },
}));

const puts = () => calls.filter((c) => c.init?.method === "PUT");
const putBody = (c: Call) => JSON.parse(String(c.init?.body));
const addedKeys = (c: Call) =>
  putBody(c).backfill.map((a: { card_id: string; generation_id: string }) => `${a.card_id}:${a.generation_id}`);

let acctSeq = 0;
async function boot() {
  vi.resetModules();
  const scenes = await import("../src/lib/scenes");
  const notebook = await import("../src/lib/sceneNotebook");
  // resetModules 뒤의 같은 저장소를 보도록, 캐시되는 부분 모킹 대신 현재 모듈의 미러만 바꾼다.
  vi.spyOn(notebook, "mirrorSceneGenerations").mockImplementation(() => {
    const generations = new Map<string, string>();
    generations.get = () => adopted ? "restore-1" : undefined;
    return generations;
  });
  const links = await import("../src/lib/sceneCardLinks");
  return { scenes, links };
}

/** 생성 카드 하나에 결과 몇 개가 쌓인 씬. */
function sceneWith(id: string, cardId: string, genIds: string[]) {
  return {
    id,
    name: id,
    cards: [{ id: cardId, kind: "generation", x: 0, y: 0, genIds }],
    edges: [],
    created_at: 1,
  };
}

describe("sceneCardLinks (카드 소속 기록)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    calls = [];
    adopted = true;
    mem.clear();
    putFails = false;
    putError = null;
    acctSeq += 1;
    localStorage.setItem("ch.activeAccount", `user${acctSeq}@test`);
    getLinks = () => Promise.resolve({ items: [] });
    getBook = null;
    localStorage.setItem(`mvhub.cardRecovery:acct:user${acctSeq}@test`, JSON.stringify({ generation: "restore-1", candidates: [] }));
  });

  it("지문은 채택한 목록에만 쓰고 예상 밖 미변경은 머리 없이 다시 받는다", async () => {
    const { links } = await boot();
    const notify = vi.fn();
    links.subscribeCardLinksLoaded(notify);
    const row = { scene_id: "s", card_id: "c", generation_id: "g" };
    getLinks = async () => ({ items: [row], revision: "a" });
    await links.refreshSceneCardLinks();
    const header = () => (calls.at(-1)?.init?.headers as Record<string, string>)["X-MVHub-Card-Revision"];
    expect(header()).toBeUndefined();
    getLinks = async () => ({ unchanged: true, revision: "a" });
    expect(await links.refreshSceneCardLinks()).toBe(true);
    expect(header()).toBe("a");
    expect(notify).toHaveBeenCalledTimes(1);
    let count = 0;
    getLinks = async () => ++count === 1 ? { unchanged: true, revision: "bad" } : { items: [] };
    expect(await links.refreshSceneCardLinks()).toBe(true);
    expect(count).toBe(2);
    expect(header()).toBeUndefined();
    expect(notify).toHaveBeenCalledTimes(2);
  });

  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it.each(["success", "throw", "ignored", "unconfirmed"])("card recovery notifies a saved record even if confirmation throws: %s", async (kind) => {
    const { links } = await boot();
    const recoveryKey = `mvhub.cardRecovery:acct:user${acctSeq}@test`;
    localStorage.removeItem(recoveryKey);
    const seen: unknown[] = [];
    const offThrow = links.subscribeCardRecovery(() => { throw Error("listener failed"); });
    const off = links.subscribeCardRecovery(() => { seen.push(JSON.parse(mem.get(recoveryKey) ?? "null")); });
    const write = localStorage.setItem, read = localStorage.getItem;
    vi.spyOn(localStorage, "setItem").mockImplementation((key, value) => {
      if (key === recoveryKey && kind === "throw") throw Error("quota");
      if (key !== recoveryKey || kind !== "ignored") write(key, value);
    });
    vi.spyOn(localStorage, "getItem").mockImplementation((key) => {
      if (key === recoveryKey && kind === "unconfirmed" && mem.has(key)) throw Error("read failed");
      return read(key);
    });
    const ok = await links.refreshSceneCardLinks();
    expect(ok).toBe(kind === "success");
    expect(seen).toEqual(kind === "success" || kind === "unconfirmed" ? [{ generation: "restore-1", candidates: [] }] : kind === "ignored" ? [null] : []);
    if (kind === "unconfirmed") {
      vi.mocked(localStorage.getItem).mockImplementation(read);
      expect(await links.refreshSceneCardLinks()).toBe(true);
      expect(seen).toHaveLength(1);
    }
    if (ok) {
      await links.refreshSceneCardLinks();
      expect(seen).toHaveLength(1);
      off(); offThrow();
      localStorage.removeItem(recoveryKey);
      await links.refreshSceneCardLinks();
      expect(seen).toHaveLength(1);
    } else { off(); offThrow(); }
    expect(puts()).toHaveLength(0);
  });

  it.each(["success", "removals", "revives"])("card recovery notifies after pending writes even on failure: %s", async (failure) => {
    const { links } = await boot();
    const scope = `acct:user${acctSeq}@test`, recoveryKey = `mvhub.cardRecovery:${scope}`;
    const removalsKey = `ch.sceneCardRemovals.v1.${encodeURIComponent(scope)}`;
    const revivesKey = `ch.sceneCardRevives.v1.${encodeURIComponent(scope)}`;
    const stale = JSON.stringify([{ scene_id: "s", card_id: "c", generation_id: "old" }]);
    localStorage.setItem(removalsKey, stale); localStorage.setItem(revivesKey, stale);
    const error = new Error("pending quota"), events: string[] = [];
    const snapshots: (string | null)[][] = [];
    const write = localStorage.setItem;
    const writes = vi.spyOn(localStorage, "setItem").mockImplementation((key, value) => {
      const kind = key === removalsKey ? "removals" : key === revivesKey ? "revives" : "archive";
      events.push(kind);
      if (kind === failure) throw error;
      write(key, value);
    });
    const offThrow = links.subscribeCardRecovery(() => { throw new Error("listener failed"); });
    const off = links.subscribeCardRecovery(() => {
      events.push("notify");
      snapshots.push([localStorage.getItem(removalsKey), localStorage.getItem(revivesKey)]);
    });
    try {
      expect(await links.refreshSceneCardLinks()).toBe(failure === "success");
      expect(events).toEqual(failure === "removals" ? ["archive", "removals", "notify"] : ["archive", "removals", "revives", "notify"]);
      expect(snapshots).toEqual([[failure === "removals" ? stale : "[]", failure === "success" ? "[]" : stale]]);
      expect(JSON.parse(localStorage.getItem(recoveryKey)!).candidates).toHaveLength(1);
      expect(writes.mock.results.filter((result) => result.type === "throw").map((result) => result.value)).toEqual(failure === "success" ? [] : [error]);
      expect(puts()).toHaveLength(0);
    } finally { off(); offThrow(); writes.mockRestore(); }
  });

  it("clean upgrade excludes server memberships from recovery candidates", async () => {
    const { scenes, links } = await boot();
    const recoveryKey = `mvhub.cardRecovery:acct:user${acctSeq}@test`;
    localStorage.removeItem(recoveryKey);
    scenes.saveScenes(null, [sceneWith("s", "c", ["known"])]);
    getLinks = () => Promise.resolve({ items: [{ scene_id: "s", card_id: "c", generation_id: "known", removed_at: null }] });
    links.initSceneCardLinks(); await vi.advanceTimersByTimeAsync(2500);
    expect(JSON.parse(localStorage.getItem(recoveryKey)!).candidates).toEqual([]);
    expect(puts()).toHaveLength(0);
    scenes.saveScenes(null, [sceneWith("s", "c", ["known", "new"])]);
    await (await import("../src/lib/sceneStore")).settleSceneStoreForTest();
    links.initSceneCardLinks(); await vi.advanceTimersByTimeAsync(2500);
    expect(puts().map(addedKeys)).toEqual([["c:new"]]);
  });

  it("3000 held memberships use bounded recovery reads and finish within two seconds", async () => {
    const { scenes, links } = await boot();
    const recoveryKey = `mvhub.cardRecovery:acct:user${acctSeq}@test`;
    const held = Array.from({ length: 3000 }, (_, i) => `g${i}`);
    localStorage.setItem(recoveryKey, JSON.stringify({ generation: "restore-1", candidates: [{
      generation: null, removals: [], revives: [], backfill: held.map((generation_id) => ({ scene_id: "s", card_id: "c", generation_id })),
    }] }));
    scenes.saveScenes(null, [sceneWith("s", "c", [...held, "new"])]);
    await (await import("../src/lib/sceneStore")).settleSceneStoreForTest();
    const reads = vi.spyOn(localStorage, "getItem");
    const started = performance.now();
    links.initSceneCardLinks(); await vi.advanceTimersByTimeAsync(2500);
    expect(performance.now() - started).toBeLessThan(2000);
    expect(reads.mock.calls.filter(([key]) => key === recoveryKey).length).toBeLessThan(30);
    expect(puts().map(addedKeys)).toEqual([["c:new"]]);
  });

  it("unknown generation isolates an old revive and prevents automatic backfill", async () => {
    adopted = false;
    const { scenes, links } = await boot();
    const scope = `acct:user${acctSeq}@test`;
    localStorage.setItem(`ch.sceneCardRevives.v1.${encodeURIComponent(scope)}`, JSON.stringify([{ scene_id: "s", card_id: "c", generation_id: "g" }]));
    scenes.saveScenes(null, [sceneWith("s", "c", ["g"])]);
    getLinks = () => Promise.resolve({ items: [], restore_generation: "restore-2" });
    links.initSceneCardLinks(); await vi.advanceTimersByTimeAsync(2500);
    expect(puts()).toHaveLength(0);
    expect(links.serverCardLinks()).toEqual([]);
  });

  async function notebookFixture() {
    const { links } = await boot();
    const store = await import("../src/lib/sceneStore");
    const notebook = await import("../src/lib/sceneNotebook");
    const { setHubFeatures } = await import("../src/lib/hubFeatures");
    setHubFeatures(["scene_writer_confirm_v1"]);
    const scope = `acct:user${acctSeq}@test`, bucket = `${scope}::_none`;
    await store.writeScenesStore({ [bucket]: [] });
    expect(await notebook.joinSceneNotebook(scope, "book", "h", {
      [bucket]: { scenes: [sceneWith("s", "c", ["removed", "revived"])],
        bases: { s: { history: "h", rev: 1, hash: "hash" } }, order: { history: "h", rev: 1 } },
    }, undefined, "restore-1")).toBe(true);
    expect(store.readConfirmedNotebookJoin(scope)).toEqual({ restoreGeneration: "restore-1" });
    expect(notebook.notebookRestoreGeneration(scope)).toBe("restore-1");
    const adoptRestored = async () => {
      const data = JSON.stringify(sceneWith("s", "c", ["removed", "revived"]));
      const { sha256Hex } = await import("../src/lib/editShare");
      const hash = await sha256Hex(data);
      getBook = async () => ({ restore_generation: "restore-2", notebook_id: "book-2", history_id: "h2",
        items: [{ id: "s", data, deleted_at: null, base: { history_id: "h2", rev: 1, hash } }],
        order: { ids: ["s"], rev: 1, history_id: "h2" } });
      notebook.setSceneNotebookTokenProvider(() => ({ account: scope, token: "token", generation: "lease-1" }));
      try {
        expect((await notebook.syncSceneNotebook()).status).toBe("ready");
        expect(store.readConfirmedNotebookJoin(scope)).toEqual({ restoreGeneration: "restore-2" });
        expect(notebook.notebookRestoreGeneration(scope)).toBe("restore-2");
      } finally { notebook.setSceneNotebookTokenProvider(() => null); }
    };
    const queue = (kind: string) => JSON.parse(localStorage.getItem(`ch.sceneCard${kind}.v1.${encodeURIComponent(scope)}`) || "[]");
    return { links, store, notebook, scope, bucket, queue, adoptRestored };
  }

  it.each([true, false])("late old GET cannot isolate adopted notebook intents (new mutation: %s)", async (mutate) => {
    const { links, queue, adoptRestored } = await notebookFixture();
    let finish!: (value: { items: unknown[]; restore_generation: string }) => void;
    getLinks = () => new Promise((resolve) => { finish = resolve; });
    const loading = links.refreshSceneCardLinks();
    await adoptRestored();
    putFails = true;
    const removing = mutate ? links.markCardGenerationsRemoved("s", "c", ["removed"]) : Promise.resolve();
    if (mutate) links.reviveCardGenerations("s", "c", ["revived"]);
    getLinks = () => Promise.resolve({ items: [], restore_generation: "restore-2" });
    finish({ items: [], restore_generation: "restore-1" });
    expect(await loading).toBe(false);
    await removing;
    if (mutate) {
      expect(queue("Removals")).toMatchObject([{ generation_id: "removed", restore_generation: "restore-2" }]);
      expect(queue("Revives")).toMatchObject([{ generation_id: "revived", restore_generation: "restore-2" }]);
    }
    expect(links.readCardRecovery()?.candidates.flatMap((candidate) => [...candidate.removals, ...candidate.revives])).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(links.readCardRecovery()?.candidates.flatMap((candidate) => [...candidate.removals, ...candidate.revives])).toEqual([]);
  });

  it.each([false, true])("discarded GET resumes pending intents promptly only after a successful reload (offline: %s)", async (offline) => {
    const { links, queue, adoptRestored } = await notebookFixture();
    let finish!: (value: { items: unknown[]; restore_generation: string }) => void;
    getLinks = () => new Promise((resolve) => { finish = resolve; });
    const loading = links.refreshSceneCardLinks();
    await adoptRestored();
    const removing = links.markCardGenerationsRemoved("s", "c", ["removed"]);
    links.reviveCardGenerations("s", "c", ["revived"]);
    getLinks = () => offline ? Promise.reject(new Error("offline")) : Promise.resolve({ items: [], restore_generation: "restore-2" });
    finish({ items: [], restore_generation: "restore-1" });
    expect(await loading).toBe(false);
    await removing;
    await vi.advanceTimersByTimeAsync(10);
    if (offline) {
      expect(puts()).toHaveLength(0);
      expect(queue("Removals")).toHaveLength(1);
      expect(queue("Revives")).toHaveLength(1);
    } else {
      expect(puts()).toHaveLength(1);
      expect(putBody(puts()[0])).toMatchObject({ restore_generation: "restore-2",
        removed: [{ generation_id: "removed" }], explicit: [{ generation_id: "revived" }] });
      expect(queue("Removals")).toEqual([]);
      expect(queue("Revives")).toEqual([]);
    }
    await vi.advanceTimersByTimeAsync(2500);
    const settledCalls = calls.length;
    await vi.advanceTimersByTimeAsync(1000);
    expect(calls).toHaveLength(settledCalls);
    if (!offline) {
      await vi.advanceTimersByTimeAsync(30_000);
      expect(calls).toHaveLength(settledCalls);
    }
  });

  it("external notebook save keeps detached-window removal and revive in the current generation", async () => {
    const { links, store, notebook, scope, bucket, queue } = await notebookFixture();
    store.writeSceneStoreAsOtherWindowForTest((all) => { all[bucket] = all[bucket].map((scene) => ({ ...scene, name: "main window edit" })); });
    expect(await store.refreshSceneStoreForTest()).toBe(true);
    // No notebook token: the detached window cannot repair the metadata via notebook sync.
    const generationAfterRefresh = notebook.notebookRestoreGeneration(scope);
    putFails = true;
    await links.markCardGenerationsRemoved("s", "c", ["removed"]);
    links.reviveCardGenerations("s", "c", ["revived"]);
    await vi.advanceTimersByTimeAsync(1);
    expect(await links.refreshSceneCardLinks()).toBe(true);
    expect(queue("Removals")).toMatchObject([{ generation_id: "removed", restore_generation: "restore-1" }]);
    expect(queue("Revives")).toMatchObject([{ generation_id: "revived", restore_generation: "restore-1" }]);
    expect(generationAfterRefresh).toBe("restore-1");
    expect(links.readCardRecovery()?.candidates).toEqual([]);
    expect(puts().flatMap((call) => putBody(call).removed)).toContainEqual({ scene_id: "s", card_id: "c", generation_id: "removed" });
    expect(puts().flatMap((call) => putBody(call).explicit)).toContainEqual({ scene_id: "s", card_id: "c", generation_id: "revived" });
  });

  it("a valid new generation still isolates genuine pre-restore removal and revive intents", async () => {
    const { links, queue, adoptRestored } = await notebookFixture();
    putFails = true;
    await links.markCardGenerationsRemoved("s", "c", ["removed"]);
    links.reviveCardGenerations("s", "c", ["revived"]);
    await vi.advanceTimersByTimeAsync(1);
    await adoptRestored();
    getLinks = () => Promise.resolve({ items: [], restore_generation: "restore-2" });
    expect(await links.refreshSceneCardLinks()).toBe(true);
    expect(queue("Removals")).toEqual([]);
    expect(queue("Revives")).toEqual([]);
    const candidates = links.readCardRecovery()!.candidates;
    expect(candidates.flatMap((candidate) => candidate.removals)).toMatchObject([{ generation_id: "removed", restore_generation: "restore-1" }]);
    expect(candidates.flatMap((candidate) => candidate.revives)).toMatchObject([{ generation_id: "revived", restore_generation: "restore-1" }]);
  });

  it("an adopted legacy scene backfills only cards added after its old scan was isolated", async () => {
    const { scenes, links } = await boot();
    localStorage.removeItem(`mvhub.cardRecovery:acct:user${acctSeq}@test`);
    scenes.saveScenes(null, [sceneWith("s", "c", ["old"])]);
    links.initSceneCardLinks(); await vi.advanceTimersByTimeAsync(2500);
    expect(puts()).toHaveLength(0);
    scenes.saveScenes(null, [sceneWith("s", "c", ["old", "new"])]);
    await (await import("../src/lib/sceneStore")).settleSceneStoreForTest();
    expect(links.localCardLinks().map((link) => link.generation_id)).toEqual(["old", "new"]);
    links.initSceneCardLinks();
    await vi.advanceTimersByTimeAsync(2500);
    expect(puts().map(addedKeys)).toEqual([["c:new"]]);
  });

  it("a generation change after PUT preserves the sent queue until isolation", async () => {
    const { scenes, links } = await boot();
    scenes.saveScenes(null, [sceneWith("s", "c", ["g"])]);
    let reads = 0;
    getLinks = () => Promise.resolve({ items: [], restore_generation: ++reads > 1 ? "restore-2" : "restore-1" });
    await links.markCardGenerationsRemoved("s", "c", ["g"]);
    const queue = localStorage.getItem(`ch.sceneCardRemovals.v1.${encodeURIComponent(`acct:user${acctSeq}@test`)}`);
    expect(JSON.parse(queue!)).toHaveLength(1);
    expect(JSON.parse(queue!)[0]).toMatchObject({ restore_generation: "restore-1", intent_id: expect.any(String) });
  });

  it("a queue storage failure does not discard a new explicit removal held in memory", async () => {
    const { scenes, links } = await boot();
    scenes.saveScenes(null, [sceneWith("s", "c", ["g"])]);
    const original = localStorage.setItem;
    const spy = vi.spyOn(localStorage, "setItem").mockImplementation((key, value) => {
      if (key.startsWith("ch.sceneCardRemovals")) throw Error("quota");
      original.call(localStorage, key, value);
    });
    try {
      await links.markCardGenerationsRemoved("s", "c", ["g"]);
      expect(puts().flatMap((call) => putBody(call).removed)).toEqual([{ scene_id: "s", card_id: "c", generation_id: "g" }]);
    } finally { spy.mockRestore(); }
  });

  // 81회차 F-A-02: 카드 소속 요청도 씬 백업과 같은 계정 확인 헤더를 싣는다. 409 를 받으면 제거 의도·백필을 그대로 두고 다시 보낸다.
  it("소속 요청(GET·PUT)에 이 탭의 계정을 싣고, 409(그사이 계정 바뀜)는 제거 의도·백필을 보존해 다시 보낸다", async () => {
    const { HttpError } = await vi.importActual<typeof import("../src/lib/http")>("../src/lib/http");
    const { scenes, links } = await boot();
    const scope = `acct:user${acctSeq}@test`;
    scenes.saveScenes(null, [sceneWith("s1", "c1", ["g1"])]);
    // 허브가 실제로 던지는 오류 그대로 — 제품 jsonFetch 의 HttpError(409)
    putError = new HttpError(409, "409: 그사이 이 PC 의 계정이 바뀌어 씬 백업을 하지 않았습니다", "그사이 이 PC 의 계정이 바뀌어 씬 백업을 하지 않았습니다");
    links.initSceneCardLinks();
    await links.markCardGenerationsRemoved("s1", "c0", ["g0"]);
    await vi.advanceTimersByTimeAsync(2500);
    const refused = puts().length;
    expect(refused).toBeGreaterThan(0);
    putError = null;
    await vi.advanceTimersByTimeAsync(30_000); // 재시도 — 제거 의도를 먼저, 그다음 백필
    const gens = (list: { generation_id: string }[]) => list.map((l) => l.generation_id);
    expect(puts().slice(refused).map(putBody).map((b) => [gens(b.removed), gens(b.backfill)])).toEqual([[["g0"], []], [[], ["g1"]]]);
    expect(calls.map((c) => (c.init?.headers as Record<string, string> | undefined)?.["X-MVHub-Expect-Account"])).toEqual(calls.map(() => scope));
  });

  it("백필 — 브라우저에만 있던 소속을 한 번 올린다", async () => {
    const { scenes, links } = await boot();
    scenes.saveScenes(null, [sceneWith("s1", "c1", ["g1", "g2"])]);
    links.initSceneCardLinks();
    await vi.advanceTimersByTimeAsync(2500);
    expect(puts().length).toBe(1);
    expect(addedKeys(puts()[0])).toEqual(["c1:g1", "c1:g2"]);
    expect(putBody(puts()[0]).removed).toEqual([]);
  });

  it("이미 서버가 아는 소속은 다시 올리지 않는다(멱등)", async () => {
    getLinks = () =>
      Promise.resolve({ items: [{ scene_id: "s1", card_id: "c1", generation_id: "g1", removed_at: null }] });
    const { scenes, links } = await boot();
    scenes.saveScenes(null, [sceneWith("s1", "c1", ["g1", "g2"])]);
    links.initSceneCardLinks();
    await vi.advanceTimersByTimeAsync(2500);
    expect(addedKeys(puts()[0])).toEqual(["c1:g2"]); // g1 은 이미 있음
  });

  it("★서버가 '뺐음'으로 표시한 소속은 백필이 되살리지 않는다", async () => {
    getLinks = () =>
      Promise.resolve({
        items: [{ scene_id: "s1", card_id: "c1", generation_id: "g1", removed_at: "2026-08-18 00:00:00" }],
      });
    const { scenes, links } = await boot();
    scenes.saveScenes(null, [sceneWith("s1", "c1", ["g1"])]); // 이 브라우저 로컬엔 아직 남아 있음
    links.initSceneCardLinks();
    await vi.advanceTimersByTimeAsync(2500);
    expect(puts().length).toBe(0);
  });

  it("★화면에서 사라져도 자동으로 제거를 보내지 않는다", async () => {
    const { scenes, links } = await boot();
    scenes.saveScenes(null, [sceneWith("s1", "c1", ["g1"])]);
    links.initSceneCardLinks();
    await vi.advanceTimersByTimeAsync(2500);
    calls = [];
    scenes.saveScenes(null, [sceneWith("s1", "c1", [])]); // 로컬에서 사라짐(낡은 목록일 수 있음)
    await vi.advanceTimersByTimeAsync(2500);
    expect(puts().length).toBe(0); // 제거를 보내면 다른 브라우저가 방금 담은 게 죽는다
  });

  it("사용자가 실제로 비우면 그때만 '뺐음'을 보낸다", async () => {
    const { links } = await boot();
    await links.markCardGenerationsRemoved("s1", "c1", ["g1", "g2"]);
    expect(puts().length).toBe(1);
    expect(putBody(puts()[0]).backfill).toEqual([]);
    expect(putBody(puts()[0]).removed.map((r: { generation_id: string }) => r.generation_id)).toEqual([
      "g1",
      "g2",
    ]);
  });

  it("제거 전송 실패는 앱을 다시 열어도 대기열에서 재시도한다", async () => {
    putFails = true;
    let loaded = await boot();
    await loaded.links.markCardGenerationsRemoved("s1", "c1", ["g1"]);
    expect(puts().length).toBe(1);

    putFails = false;
    loaded = await boot(); // 모듈 재시작 — 메모리가 아니라 localStorage 대기열에서 복구해야 한다
    loaded.links.initSceneCardLinks();
    await vi.advanceTimersByTimeAsync(2500);

    expect(puts().length).toBe(2);
    expect(putBody(puts()[1]).removed[0]).toEqual({
      scene_id: "s1",
      card_id: "c1",
      generation_id: "g1",
    });
  });

  it("제거 전송이 성공하면 재시작 뒤 중복 전송하지 않는다", async () => {
    let loaded = await boot();
    await loaded.links.markCardGenerationsRemoved("s1", "c1", ["g1"]);
    expect(puts().length).toBe(1);

    loaded = await boot();
    loaded.links.initSceneCardLinks();
    await vi.advanceTimersByTimeAsync(2500);
    expect(puts().length).toBe(1);
  });

  it("제거 직후 서버 읽기가 낡아도 자동 추가가 같은 소속을 되살리지 않는다", async () => {
    const { scenes, links } = await boot();
    scenes.saveScenes(null, [sceneWith("s1", "c1", ["g1"])]); // 화면 저장이 늦은 최악 조건

    await links.markCardGenerationsRemoved("s1", "c1", ["g1"]);

    expect(puts().length).toBe(1);
    expect(putBody(puts()[0]).removed[0].generation_id).toBe("g1");
    expect(putBody(puts()[0]).backfill).toEqual([]);
  });

  it("명시적 부활(undo)은 explicit 로 전송되고 tombstone 을 오버레이로 즉시 가린다", async () => {
    const { links } = await boot();
    getLinks = () =>
      Promise.resolve({
        items: [{ scene_id: "s1", card_id: "c1", generation_id: "g1", removed_at: "2026-01-01" }],
      });
    links.initSceneCardLinks();
    await vi.advanceTimersByTimeAsync(2500);
    // 부활 의도 즉시: 네트워크 왕복 전에도 serverCardLinks() 에서 tombstone 이 가려진다 —
    // undo 복원 직후의 병합이 방금 살린 결과를 도로 지우지 않는 근거.
    links.reviveCardGenerations("s1", "c1", ["g1"]);
    const masked = links.serverCardLinks("s1").find((l) => l.generation_id === "g1");
    expect(masked?.removed_at ?? null).toBeNull();
    await vi.advanceTimersByTimeAsync(2500);
    const withExplicit = puts().find((c) => (putBody(c).explicit || []).length > 0);
    expect(withExplicit).toBeTruthy();
    expect(putBody(withExplicit!).explicit[0]).toEqual({
      scene_id: "s1",
      card_id: "c1",
      generation_id: "g1",
    });
    // 자동 백필(backfill)로는 절대 안 나간다 — tombstone 해제는 명시 의도만 가능.
    for (const c of puts()) {
      const backfillIds = (putBody(c).backfill || []).map(
        (a: { generation_id: string }) => a.generation_id,
      );
      expect(backfillIds).not.toContain("g1");
    }
  });

  // Codex 43회차 리뷰 — 서버는 한 요청의 added(+backfill)·explicit·removed 를 합쳐 2000 까지만 받는다. explicit 은 구서버 호환으로 added 에
  //  한 번 더 실리므로, 되살리기 1000 + 못 보낸 빼기 1 을 목록마다 1000씩 자르면 2001 로 거절되고 같은 요청을 끝없이 다시 보냈다
  //  (파일로 되살린 씬은 한꺼번에 많이 되살린다).
  it("되살리기와 빼기가 섞여도 한 요청의 합계가 서버 상한(2000)을 넘지 않게 나눠 보내고, 끝나면 다시 보내지 않는다", async () => {
    const { links } = await boot();
    links.initSceneCardLinks();
    await vi.advanceTimersByTimeAsync(2500);
    putFails = true; // 빼기 하나가 못 나간 채 대기열에 남는다
    await links.markCardGenerationsRemoved("s1", "c9", ["gone"]);
    const ids = Array.from({ length: 1000 }, (_, i) => `g${i}`);
    links.reviveCardGenerations("s1", "c1", ids);
    await vi.advanceTimersByTimeAsync(100);
    putFails = false;
    calls = [];
    await vi.advanceTimersByTimeAsync(31_000); // 재시도
    const sent = puts().map(putBody);
    expect(sent.length).toBeGreaterThan(1);
    for (const body of sent) expect(body.explicit.length * 2 + body.backfill.length + body.removed.length).toBeLessThanOrEqual(2000);
    expect(sent.flatMap((b) => b.explicit.map((l: { generation_id: string }) => l.generation_id)).sort()).toEqual([...ids].sort());
    expect(sent.flatMap((b) => b.removed.map((l: { generation_id: string }) => l.generation_id))).toEqual(["gone"]);
    calls = [];
    await vi.advanceTimersByTimeAsync(61_000);
    expect(puts().filter((c) => putBody(c).explicit.length || putBody(c).removed.length)).toEqual([]); // 다 보냈으면 대기열이 비어 다시 보내지 않는다
  });

  it("서버 읽기 실패 시 아무것도 올리지 않는다(무엇이 새 것인지 모르므로)", async () => {
    getLinks = () => Promise.reject(new Error("401"));
    const { scenes, links } = await boot();
    scenes.saveScenes(null, [sceneWith("s1", "c1", ["g1"])]);
    links.initSceneCardLinks();
    await vi.advanceTimersByTimeAsync(2500);
    expect(puts().length).toBe(0);
  });

  it("올리기 실패는 다음 시도에 그대로 다시 올린다", async () => {
    const { scenes, links } = await boot();
    scenes.saveScenes(null, [sceneWith("s1", "c1", ["g1"])]);
    putFails = true;
    links.initSceneCardLinks();
    await vi.advanceTimersByTimeAsync(2500);
    expect(puts().length).toBe(1);
    putFails = false;
    await vi.advanceTimersByTimeAsync(31_000); // 백오프 재시도
    expect(addedKeys(puts()[1])).toEqual(["c1:g1"]);
  });

  it("서버 읽기 성공 시 화면에 합치라고 알린다(빈 응답이면 안 알림)", async () => {
    getLinks = () =>
      Promise.resolve({ items: [{ scene_id: "s1", card_id: "c1", generation_id: "g1", removed_at: null }] });
    const { scenes, links } = await boot();
    scenes.saveScenes(null, [sceneWith("s1", "c1", [])]);
    let notified = 0;
    links.subscribeCardLinksLoaded(() => (notified += 1));
    links.initSceneCardLinks();
    await vi.advanceTimersByTimeAsync(2500);
    expect(notified).toBe(1);
  });

  it("다른 브라우저에서 뒤늦게 담은 결과를 30초 안에 다시 읽어 알린다", async () => {
    let remoteItems: unknown[] = [];
    getLinks = () => Promise.resolve({ items: remoteItems });
    const { scenes, links } = await boot();
    scenes.saveScenes(null, [sceneWith("s1", "c1", [])]);
    let notified = 0;
    links.subscribeCardLinksLoaded(() => (notified += 1));
    links.initSceneCardLinks();
    await vi.advanceTimersByTimeAsync(2500);
    expect(calls.filter((call) => !call.init?.method).length).toBe(1);

    remoteItems = [{ scene_id: "s1", card_id: "c1", generation_id: "g-other", removed_at: null }];
    await vi.advanceTimersByTimeAsync(30_000);

    expect(calls.filter((call) => !call.init?.method).length).toBe(2);
    expect(notified).toBe(1);
    expect(links.serverCardLinks("s1").map((link) => link.generation_id)).toEqual(["g-other"]);
  });

  it("숨김 예약은 멈추고 복귀 미변경에서도 다른 창의 보류 의도를 채택한다", async () => {
    const { links } = await boot();
    const doc = Object.assign(new EventTarget(), { visibilityState: "visible" });
    vi.stubGlobal("document", doc);
    try {
      const row = { scene_id: "s1", card_id: "c1", generation_id: "g1" };
      getLinks = async () => ({ items: [row], revision: "rev" });
      links.initSceneCardLinks();
      await vi.advanceTimersByTimeAsync(2500);
      doc.visibilityState = "hidden";
      doc.dispatchEvent(new Event("visibilitychange"));
      await vi.advanceTimersByTimeAsync(60000);
      expect(calls).toHaveLength(1);
      const scope = `acct:user${acctSeq}@test`;
      localStorage.setItem(`ch.sceneCardRemovals.v1.${encodeURIComponent(scope)}`, JSON.stringify([
        { ...row, restore_generation: "restore-1", intent_id: "other" },
      ]));
      getLinks = async () => ({ unchanged: true, revision: "rev" });
      doc.visibilityState = "visible";
      doc.dispatchEvent(new Event("visibilitychange"));
      await vi.advanceTimersByTimeAsync(0);
      expect(calls).toHaveLength(2);
      expect(links.serverCardLinks()[0].removed_at).toBeTruthy();
    } finally { vi.unstubAllGlobals(); }
  });

  it("자동 백필 뒤 재확인과 다음 갱신에는 이전 지문을 쓰지 않는다", async () => {
    const { scenes, links } = await boot();
    scenes.saveScenes(null, [sceneWith("s1", "c1", ["g1"])]);
    getLinks = async () => ({ items: [], revision: "before" });
    links.initSceneCardLinks();
    await vi.advanceTimersByTimeAsync(2500);
    expect(puts()).toHaveLength(1);
    await links.refreshSceneCardLinks();
    const gets = calls.filter(c => !c.init?.method);
    expect(gets).toHaveLength(3);
    for (const c of gets) expect(c.init?.headers).not.toHaveProperty("X-MVHub-Card-Revision");
  });

  it("주기 갱신 응답이 같으면 화면 합치기를 반복 호출하지 않는다", async () => {
    getLinks = () =>
      Promise.resolve({
        items: [{ scene_id: "s1", card_id: "c1", generation_id: "g1", removed_at: null }],
      });
    const { links } = await boot();
    let notified = 0;
    links.subscribeCardLinksLoaded(() => (notified += 1));
    links.initSceneCardLinks();
    await vi.advanceTimersByTimeAsync(2500);
    expect(notified).toBe(1);

    await vi.advanceTimersByTimeAsync(30_000);
    expect(notified).toBe(1);
  });

  it("여러 씬·여러 카드를 한 번에 모은다", async () => {
    const { scenes, links } = await boot();
    scenes.saveScenes(null, [sceneWith("s1", "c1", ["g1"]), sceneWith("s2", "c2", ["g2"])]);
    links.initSceneCardLinks();
    await vi.advanceTimersByTimeAsync(2500);
    const body = putBody(puts()[0]);
    expect(body.backfill.map((a: { scene_id: string }) => a.scene_id)).toEqual(["s1", "s2"]);
  });
});

// ── 합치기(2단계) — 순수 함수라 타이머·fetch 없이 검사 ─────────────────
describe("mergeCardLinksIntoScenes (씬 열 때 합치기)", () => {
  type Card = { id: string; kind: string; genId?: string | null; genIds?: string[] };
  const scene = (id: string, cards: Card[]) => ({ id, cards });
  const link = (s: string, c: string, g: string, removed_at: string | null = null) => ({
    scene_id: s,
    card_id: c,
    generation_id: g,
    removed_at,
  });
  let merge: typeof import("../src/lib/sceneCardLinks").mergeCardLinksIntoScenes;

  beforeEach(async () => {
    vi.resetModules();
    merge = (await import("../src/lib/sceneCardLinks")).mergeCardLinksIntoScenes;
  });

  it("서버에만 있는 생성물이 카드에 더해진다(다른 브라우저에서 담은 것)", () => {
    const out = merge(
      [scene("s1", [{ id: "c1", kind: "generation", genIds: ["g1"] }])],
      [link("s1", "c1", "g1"), link("s1", "c1", "g2")],
    );
    expect(out?.[0].cards[0].genIds).toEqual(["g1", "g2"]);
  });

  it("서버가 뺐다고 표시한 생성물은 카드에서 빠진다", () => {
    const out = merge(
      [scene("s1", [{ id: "c1", kind: "generation", genIds: ["g1", "g2"] }])],
      [link("s1", "c1", "g2", "2026-08-18 00:00:00")],
    );
    expect(out?.[0].cards[0].genIds).toEqual(["g1"]);
  });

  it("서버가 뺀 생성물의 Comfy 출력도 함께 뗀다 — 남으면 지운 결과가 View·입력에 남는다", () => {
    const outputs = [{ kind: "image", url: "/media/a.png", saved_generation_id: "g1" }, { kind: "image", url: "/media/b.png", saved_generation_id: "g2" }, { kind: "text", text: "글" }];
    const comfy = (genIds: string[], list = outputs) => ({ id: "c1", kind: "comfy", genIds, genId: genIds[genIds.length - 1], comfyCfg: { content: "{}", outputs: list } });
    const out = merge([scene("s1", [comfy(["g1", "g2"])])], [link("s1", "c1", "g2", "2026-08-18 00:00:00")]);
    const card = out?.[0].cards[0] as ReturnType<typeof comfy>;
    expect(card.genIds).toEqual(["g1"]);
    expect(card.comfyCfg.outputs).toEqual([outputs[0], outputs[2]]);
    expect(card.comfyCfg.content).toBe("{}");
    // 목록은 이미 비었는데 출력만 남은 카드 — 옛 합치기가 남긴 것도 뗀다
    const leftover = merge([scene("s1", [comfy(["g1"])])], [link("s1", "c1", "g2", "2026-08-18 00:00:00")]);
    expect((leftover?.[0].cards[0] as ReturnType<typeof comfy>).comfyCfg.outputs).toEqual([outputs[0], outputs[2]]);
    // 뗀 뒤에는 바뀔 것이 없어 저장 고리가 돌지 않는다
    expect(merge(out as never, [link("s1", "c1", "g2", "2026-08-18 00:00:00")])).toBeNull();
  });

  it("★바뀐 게 없으면 null — 저장→알림→합치기 고리를 끊는다", () => {
    expect(
      merge([scene("s1", [{ id: "c1", kind: "generation", genIds: ["g1"] }])], [link("s1", "c1", "g1")]),
    ).toBeNull();
    expect(merge([scene("s1", [{ id: "c1", kind: "generation", genIds: [] }])], [])).toBeNull();
  });

  it("서버에만 있는 카드 번호는 무시한다(카드는 씬이 소유)", () => {
    expect(
      merge(
        [scene("s1", [{ id: "c1", kind: "generation", genIds: ["g1"] }])],
        [link("s1", "c1", "g1"), link("s1", "cGhost", "g9")],
      ),
    ).toBeNull();
  });

  it("대표가 빠지면 남은 것 중 마지막으로 옮긴다(빈 카드로 보이지 않게)", () => {
    const out = merge(
      [scene("s1", [{ id: "c1", kind: "generation", genId: "g2", genIds: ["g1", "g2"] }])],
      [link("s1", "c1", "g2", "2026-08-18 00:00:00")],
    );
    expect(out?.[0].cards[0].genId).toBe("g1");
    expect(out?.[0].cards[0].genIds).toEqual(["g1"]);
  });

  it("결과가 쌓이지 않는 카드는 건드리지 않는다", () => {
    expect(merge([scene("s1", [{ id: "c1", kind: "text" }])], [link("s1", "c1", "g1")])).toBeNull();
  });

  it("안 바뀐 씬은 원래 객체를 그대로 둔다(불필요한 재렌더 방지)", () => {
    const keep = scene("s2", [{ id: "c2", kind: "generation", genIds: ["gx"] }]);
    const out = merge(
      [scene("s1", [{ id: "c1", kind: "generation", genIds: [] }]), keep],
      [link("s1", "c1", "g1")],
    );
    expect(out?.[1]).toBe(keep);
  });
});
