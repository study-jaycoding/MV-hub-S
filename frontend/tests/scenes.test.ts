import { dynamicFixture, v3Fixture } from "./comfyDynamicFixture";
// scenes 순수 헬퍼 특성화 — 변형 id·지문(양방향 동기화 안정성 근거).
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import {
  variantIds,
  preserveRepresentatives,
  sceneRefFingerprint,
  settleComfyRunning,
  cardBatch,
  adoptLegacyBucket,
  listScenes,
  saveScenes,
  getActiveSceneId,
  exportSceneText,
  exportSceneKeepText,
  importScene,
  parseSceneImport,
  readStoredScene, listPersistedScenes, mergeScenesFromBackup,
  SCENE_EXPORT_FORMAT,
  SCENE_EXPORT_VERSION,
  sceneExportVersion,
  type Scene,
} from "../src/lib/scenes";

it("gap plan: scene v2, keep and stored-scene readers preserve v4 and damaged plans without downgrade", () => {
  const plan = { "7|model.reference_images": { fields: ["model.reference_images.image_1"], required: ["model.reference_images.image_1"], end: 2, definitionKey: "0".repeat(64) } };
  const scene: Scene = { id: "plan", name: "plan", created_at: 0, edges: [], cards: [{ id: "c", kind: "comfy", x: 0, y: 0,
    comfyCfg: { content: '{"7":{"class_type":"Node","inputs":{}}}', inputBindingVersion: 4, inputGroupPlan: plan,
      inputNodes: [{ id: "r", kind: "ref", x: 0, y: 0 }], inputNodeOf: { "7|model.reference_images": "r" }, inputRoles: { "7|model.reference_images": "multimodal" } } }] };
  for (const text of [exportSceneText(scene), exportSceneKeepText(scene, "keep")]) {
    expect(JSON.parse(text).version).toBe(2);
    expect(parseSceneImport(text).cards[0].comfyCfg).toMatchObject({ inputBindingVersion: 4, inputGroupPlan: plan });
  }
  expect(readStoredScene(JSON.parse(JSON.stringify(scene)))?.cards[0].comfyCfg).toMatchObject({ inputBindingVersion: 4, inputGroupPlan: plan });
});

it.each([
  undefined,
  { content: "{}", paramValues: { "1|seed": 7 } },
  { content: "{}", inputBindingVersion: 2 as const, inputRoles: { "1|text": "prompt" as const }, cutLinks: ["1|text"] },
  { content: "{}", outputs: [{ kind: "text" as const, text: "result" }] },
])("comfy_scene_exports_v2: %j", comfyCfg => {
  const scene: Scene = { id: "s", name: "Comfy", created_at: 1, edges: [],
    cards: [{ id: "c", kind: "comfy", x: 0, y: 0, comfyCfg }] };
  for (const text of [exportSceneText(scene), exportSceneKeepText(scene, scene.name)]) {
    expect(JSON.parse(text).version).toBe(2);
    expect(parseSceneImport(text).cards[0].kind).toBe("comfy");
  }
});

it("non_comfy_scene_exports_v1", () => {
  const scene: Scene = { id: "s", name: "Text", created_at: 1, edges: [], cards: [{ id: "t", kind: "text", x: 0, y: 0 }] };
  for (const text of [exportSceneText(scene), exportSceneKeepText(scene, scene.name)]) {
    expect(JSON.parse(text).version).toBe(1);
    expect(parseSceneImport(text).cards[0].kind).toBe("text");
  }
  for (const raw of [null, [], {}, { cards: null }, { cards: [null] }, { cards: [1] }]) expect(sceneExportVersion(raw)).toBe(2);
});

it("asset_folder_set_exports_v3 — 1359 가 라이브러리 폴더로 읽지 않게(라이브러리 SET 만이면 v1 그대로)", () => {
  const set = (folder: object): Scene => ({ id: "s", name: "Set", created_at: 1, edges: [], cards: [{ id: "c", kind: "set", x: 0, y: 0, setCfg: { folder } as never }] });
  const asset = set({ kind: "asset", project: "Project", projectId: "p", path: "CH/매튜" });
  for (const text of [exportSceneText(asset), exportSceneKeepText(asset, asset.name)]) {
    expect(JSON.parse(text).version).toBe(3);
    expect(parseSceneImport(text).cards[0].setCfg?.folder).toMatchObject({ kind: "asset", project: "Project", path: "CH/매튜" });
  }
  expect(JSON.parse(exportSceneText(set({ projectId: "p", path: "ep01" }))).version).toBe(1);
  expect(sceneExportVersion({ cards: [{ kind: "comfy" }, asset.cards[0]] })).toBe(3);
  expect(() => parseSceneImport(JSON.stringify({ ...JSON.parse(exportSceneText(asset)), version: 5 }))).toThrow("v5");
});

it("page relation and trash marks export v3 — empty trash fields keep the old judgement", () => {
  const cards = [{ id: "t", kind: "text", x: 0, y: 0 }];
  expect(sceneExportVersion({ cards, pageOf: { parentId: "p" } })).toBe(3);
  for (const mark of [{ trashedAt: 1 }, { trashBatch: "b" }, { trashRoot: "r" }]) expect(sceneExportVersion({ cards, ...mark })).toBe(3);
  expect(sceneExportVersion({ cards, pageOf: undefined, trashedAt: undefined, trashBatch: undefined, trashRoot: undefined })).toBe(1);
  expect(sceneExportVersion({ cards: [{ kind: "memo" }], trashedAt: undefined })).toBe(2);
});

it("public scene export scrubs each Comfy copy while private keeps preserve all originals", () => {
  const content = JSON.stringify({ "7": { class_type: "Node", inputs: { my_api_key: "PRIVATE_BODY", settings: { cache_path: "C:/PRIVATE_CACHE" } },
    _meta: { title: "Kept", account_email: "PRIVATE_EMAIL" }, extra: "PRIVATE_EXTRA" } });
  const scene: Scene = { id: "s", name: "S", created_at: 1, edges: [], cards: [{ id: "c", kind: "comfy", x: 0, y: 0,
    comfyCfg: { content, paramValues: { "7|x-auth-token": "PRIVATE_FLAT" }, params: [{ key: "7|tokenizer", label: "Tokenizer", type: "text", choices: ["PRIVATE_CHOICE"] }] } }] };
  const before = structuredClone(scene), exported = exportSceneText(scene);
  expect(exported).not.toContain("PRIVATE");
  const cfg = parseSceneImport(exported).cards[0].comfyCfg!;
  expect(cfg.comfyPublic?.rerun_blocked).toBe(true);
  expect(cfg.comfyPublic?.redacted_slots).toHaveLength(3);
  expect(parseSceneImport(exportSceneKeepText(scene, "Keep")).cards[0].comfyCfg).toMatchObject(scene.cards[0].comfyCfg!);
  expect(scene).toEqual(before);
});

it("accepts_only_versions_1_to_4", () => {
  const file = { format: SCENE_EXPORT_FORMAT, scene: { name: "S", cards: [], edges: [] } };
  for (const version of [1, 2, 3, 4]) expect(parseSceneImport(JSON.stringify({ ...file, version })).cards).toEqual([]);
  for (const version of [null, true, false, "1", "2", "3", 0, -1, 1.5, 5])
    expect(() => parseSceneImport(JSON.stringify({ ...file, version }))).toThrow("지원하지 않는 씬 파일 버전");
});

it("legacy_v1_is_not_upgraded", () => {
  const { card, ref, edges } = dynamicFixture();
  for (const inputBindingVersion of [undefined, 1, 2] as const) {
    const scene = { name: "S", cards: [{ ...card, comfyCfg: { ...card.comfyCfg, inputBindingVersion } }, ref], edges };
    const read = (version: number) => parseSceneImport(JSON.stringify({ format: SCENE_EXPORT_FORMAT, version, scene }));
    expect(read(1)).toEqual(read(2));
    expect(read(1).cards[0].comfyCfg).toEqual(readStoredScene({ id: "s", created_at: 1, ...scene }).cards[0].comfyCfg);
    if (inputBindingVersion !== undefined) expect(read(1).cards[0].comfyCfg?.inputBindingVersion).toBe(inputBindingVersion);
    expect(read(1).edges).toEqual(edges);
    expect(read(1).cards[0].comfyCfg?.inputRoles).toEqual(card.comfyCfg?.inputRoles);
  }
  const legacy = { name: "S", cards: [{ ...card, comfyCfg: { content: card.comfyCfg!.content } }], edges: [] };
  expect(parseSceneImport(JSON.stringify({ format: SCENE_EXPORT_FORMAT, version: 1, scene: legacy })).cards[0].comfyCfg?.inputBindingVersion).toBeUndefined();
});
import { saveJSON, saveString } from "../src/lib/storage";
import { settleSceneStoreForTest, writeScenesStore } from "../src/lib/sceneStore";
import { STORAGE_KEYS } from "../src/lib/storageKeys";
import { setAccountScope } from "../src/lib/accountScope";
import { cacheComfyDisplayMetadata } from '../src/lib/comfyDisplayMetadata';
import { invalidateComfyMetadata } from '../src/lib/comfyWorkflow';

it('H4 scene serialization and both exports exclude display memory', () => {
  invalidateComfyMetadata();
  const content = '{"1":{"class_type":"Unknown","inputs":{"seed":7}}}';
  cacheComfyDisplayMetadata(content, { display_metadata: { scope: 'MEMORY_SCOPE', metadata: { Unknown: {
    api_node: null, input_types: { seed: 'INT' }, outputs: [{ index: 0, name: 'MEMORY_OUTPUT', type: 'IMAGE' }], input_definitions: [],
  } }, sources: { Unknown: { source: 'memory', checked_at: 1 } } } });
  const scene: Scene = { id: 'h4', name: 'H4', created_at: 1, cards: [{ id: 'c', kind: 'comfy', x: 0, y: 0, comfyCfg: { content } }], edges: [] };
  for (const serialized of [JSON.stringify(scene), exportSceneText(scene), exportSceneKeepText(scene, 'Keep')]) {
    expect(serialized).not.toContain('MEMORY_SCOPE');
    expect(serialized).not.toContain('MEMORY_OUTPUT');
    expect(serialized).not.toContain('display_metadata');
  }
  invalidateComfyMetadata();
});

it("D-3 J1: scene Export is public while the personal keep retains original Comfy inputs", () => {
  const content = '{"1":{"class_type":"LoadImage","inputs":{"image":"private.png"}},"2":{"class_type":"Sampler","inputs":{"seed":18446744073709551615}}}';
  const value: Scene = { id: "s", name: "Scene", created_at: 1, edges: [], cards: [{ id: "c", kind: "comfy", x: 0, y: 0,
    comfyCfg: { content, error: "C:/private/error", paramValues: { "1|image": "private.png" } } }] };
  const exported = exportSceneText(value);
  expect(exported).not.toContain("private");
  expect(parseSceneImport(exported).cards[0].comfyCfg?.content).toContain("18446744073709551615");
  expect(parseSceneImport(exportSceneKeepText(value, "Keep")).cards[0].comfyCfg?.content).toBe(content);
  expect(value.cards[0].comfyCfg?.error).toBe("C:/private/error");
});

// node 환경엔 localStorage 가 없어 인메모리 목을 심는다(계정 네임스페이스·이관 검증용).
function storageMock(): Storage {
  const store: Record<string, string> = {};
  return {
    getItem: (k: string) => (k in store ? store[k] : null),
    setItem: (k: string, v: string) => { store[k] = String(v); },
    removeItem: (k: string) => { delete store[k]; },
    clear: () => { for (const k of Object.keys(store)) delete store[k]; },
    key: (i: number) => Object.keys(store)[i] ?? null,
    get length() { return Object.keys(store).length; },
  } as Storage;
}
function installStorageMocks() {
  (globalThis as { localStorage?: Storage }).localStorage = storageMock();
  (globalThis as { sessionStorage?: Storage }).sessionStorage = storageMock();
}
const mkScene = (id: string): Scene => ({ id, name: id, cards: [], edges: [], created_at: 1 });

describe("scenes 계정 네임스페이스", () => {
  beforeEach(installStorageMocks);
  afterEach(() => {
    delete (globalThis as { sessionStorage?: Storage }).sessionStorage;
  });

  it("계정별로 씬이 분리된다(전환해도 안 섞임, 되돌아오면 복원)", async () => {
    saveString(STORAGE_KEYS.activeAccount, "a@x.com");
    setAccountScope("a@x.com");
    await saveScenes(null, [mkScene("A1")]);
    expect(listScenes(null).map((s) => s.id)).toEqual(["A1"]);

    saveString(STORAGE_KEYS.activeAccount, "b@x.com"); // 계정 전환
    setAccountScope("b@x.com");
    expect(listScenes(null)).toEqual([]); // A 씬 안 보임
    await saveScenes(null, [mkScene("B1")]);

    saveString(STORAGE_KEYS.activeAccount, "a@x.com"); // 되돌아옴
    setAccountScope("a@x.com");
    expect(listScenes(null).map((s) => s.id)).toEqual(["A1"]); // A 씬 복원
  });

  it("네임스페이스 이전(레거시 _none) 씬을 현재 계정으로 1회 이관하고 옛 키는 제거", async () => {
    await writeScenesStore({ _none: [mkScene("OLD")] }); // 옛 데이터(이관 때 따라온 옛 키)
    saveString(STORAGE_KEYS.activeAccount, "a@x.com");
    setAccountScope("a@x.com");
    // 귀속은 저장소에 **확정된 뒤에만** 보인다 — 먼저 보여 주면, 다른 계정 창이 그사이 먼저 확정했을 때
    // 남의 것이 된 씬을 보고 고치게 된다. 목록을 읽는 것이 귀속을 요청한다(부팅은 확정까지 기다린다).
    expect(listScenes(null)).toEqual([]);
    expect(await settleSceneStoreForTest()).toBe(true);
    expect(listScenes(null).map((s) => s.id)).toEqual(["OLD"]); // 현재 계정으로 이관돼 보임

    // 다른 계정은 이관된 옛 씬을 다시 가져가지 않는다(옛 키 제거됨).
    saveString(STORAGE_KEYS.activeAccount, "b@x.com");
    setAccountScope("b@x.com");
    expect(listScenes(null)).toEqual([]);
    expect(await settleSceneStoreForTest()).toBe(true);
    expect(listScenes(null)).toEqual([]);
  });

  it("로그인 없음(AUTH off 로컬)은 local 네임스페이스로 유지", async () => {
    await writeScenesStore({ _none: [mkScene("LOCAL")] });
    // activeAccount 없음
    expect(await adoptLegacyBucket(null)).toBe(true); // 부팅이 하는 일 — 확정까지 기다린다
    expect(listScenes(null).map((s) => s.id)).toEqual(["LOCAL"]); // 로컬도 옛 씬 유지(이관)
    expect(getActiveSceneId(null)).toBeNull();
  });

  it("다른 탭의 로그인으로 activeAccount가 바뀌어도 현재 탭의 씬 범위는 유지", async () => {
    saveString(STORAGE_KEYS.activeAccount, "a@x.com");
    setAccountScope("a@x.com");
    await saveScenes(null, [mkScene("A1")]);

    // 다른 탭이 B로 로그인하면 공유 localStorage 마커는 B가 되지만 이 탭 인증은 여전히 A다.
    saveString(STORAGE_KEYS.activeAccount, "b@x.com");
    expect(listScenes(null).map((s) => s.id)).toEqual(["A1"]);
    await saveScenes(null, [mkScene("A2")]);

    setAccountScope("b@x.com"); // 이 탭도 실제로 B 인증이 확인된 뒤에만 전환
    expect(listScenes(null)).toEqual([]);
    setAccountScope("a@x.com");
    expect(listScenes(null).map((s) => s.id)).toEqual(["A2"]);
  });
});

describe("cardBatch", () => {
  it("기본값 1, 정상값 유지", async () => {
    expect(cardBatch(undefined)).toBe(1);
    expect(cardBatch({})).toBe(1);
    expect(cardBatch({ batchCount: 3 })).toBe(3);
  });
  it("범위·비정상값 안전화(1~4 정수)", async () => {
    expect(cardBatch({ batchCount: 99 })).toBe(4); // 손상/임포트 상한 clamp
    expect(cardBatch({ batchCount: 0 })).toBe(1);
    expect(cardBatch({ batchCount: 2.9 })).toBe(2); // 정수화
    expect(cardBatch({ batchCount: NaN })).toBe(1);
    expect(cardBatch({ batchCount: "x" as unknown as number })).toBe(1);
  });
});

describe("variantIds", () => {
  it("genIds 가 있으면 그것을(순서 보존)", async () => {
    expect(variantIds({ genIds: ["a", "b"], genId: "b" })).toEqual(["a", "b"]);
  });
  it("genIds 없고 genId 만 있으면 [genId]", async () => {
    expect(variantIds({ genIds: undefined, genId: "solo" })).toEqual(["solo"]);
  });
  it("둘 다 없으면 빈 배열", async () => {
    expect(variantIds({ genIds: undefined, genId: null })).toEqual([]);
  });
});

describe("preserveRepresentatives (대표 undo 제외)", () => {
  const mk = (o: Partial<Scene["cards"][number]>): Scene["cards"][number] =>
    ({ id: "c", kind: "generation", x: 0, y: 0, ...o }) as Scene["cards"][number];
  it("현재 대표(genId)를 복원 대상에 병합 — 대표는 되돌리지 않는다", async () => {
    const target = [mk({ id: "c", genIds: ["a", "b"], genId: "a" })]; // 스냅샷 대표=a
    const current = [mk({ id: "c", genIds: ["a", "b"], genId: "b" })]; // 지금 대표=b
    expect(preserveRepresentatives(target, current)[0].genId).toBe("b");
  });
  it("현재 대표가 스냅샷 변형목록에 없으면 목록에 포함시켜 유효화(깨진 참조 방지)", async () => {
    const target = [mk({ id: "c", genIds: ["a"], genId: "a" })]; // 스냅샷엔 b 없음
    const current = [mk({ id: "c", genIds: ["a", "b"], genId: "b" })];
    const out = preserveRepresentatives(target, current)[0];
    expect(out.genId).toBe("b");
    expect(out.genIds).toContain("b");
  });
  it("현재 대표가 없거나(빈 카드) 같으면 스냅샷 그대로", async () => {
    const target = [mk({ id: "c", genIds: ["a"], genId: "a" })];
    expect(preserveRepresentatives(target, [mk({ id: "c", genId: null })])[0].genId).toBe("a"); // 현재 대표 없음
    expect(preserveRepresentatives(target, [mk({ id: "c", genId: "a" })])[0]).toBe(target[0]); // 같으면 동일 참조
  });
  it("현재 목록에 없는 카드는 스냅샷 그대로", async () => {
    const target = [mk({ id: "gone", genIds: ["a"], genId: "a" })];
    expect(preserveRepresentatives(target, [])[0].genId).toBe("a");
  });
  it("comfy 는 워크플로(content) 바뀌면 대표 보존 안 함 — 옛 결과를 새 워크플로에 안 붙임", async () => {
    const target = [mk({ id: "c", kind: "comfy", genIds: [], genId: null, comfyCfg: { content: "NEW" } } as Partial<Scene["cards"][number]>)];
    const current = [mk({ id: "c", kind: "comfy", genId: "old", comfyCfg: { content: "OLD" } } as Partial<Scene["cards"][number]>)];
    const out = preserveRepresentatives(target, current)[0];
    expect(out.genId ?? null).toBeNull(); // 옛 워크플로 대표 'old' 를 새 워크플로에 주입하지 않음
    expect(out.genIds ?? []).toEqual([]);
  });
  it("comfy 라도 워크플로 같으면 대표 보존", async () => {
    const target = [mk({ id: "c", kind: "comfy", genIds: ["a"], genId: "a", comfyCfg: { content: "SAME" } } as Partial<Scene["cards"][number]>)];
    const current = [mk({ id: "c", kind: "comfy", genIds: ["a", "b"], genId: "b", comfyCfg: { content: "SAME" } } as Partial<Scene["cards"][number]>)];
    expect(preserveRepresentatives(target, current)[0].genId).toBe("b");
  });
});

describe("settleComfyRunning (생성중 박제 방지·치유)", () => {
  const mkComfy = (cfg: Record<string, unknown>): Scene["cards"][number] =>
    ({ id: "c", kind: "comfy", x: 0, y: 0, comfyCfg: cfg }) as Scene["cards"][number];
  it("running + 결과 있음 → done (이전 결과 표시 유지)", async () => {
    const out = settleComfyRunning([mkComfy({ status: "running", outputs: [{ kind: "image", url: "u" }] })]);
    expect(out[0].comfyCfg!.status).toBe("done");
  });
  it("running + 결과 없음 → idle", async () => {
    const out = settleComfyRunning([mkComfy({ status: "running" })]);
    expect(out[0].comfyCfg!.status).toBe("idle");
  });
  it("running + 레거시 단일 output.url 만 있어도 → done (하위호환)", async () => {
    const out = settleComfyRunning([mkComfy({ status: "running", output: { url: "u", kind: "image" } })]);
    expect(out[0].comfyCfg!.status).toBe("done");
  });
  it("keep(실제 실행 중)이면 running 그대로", async () => {
    const out = settleComfyRunning([mkComfy({ status: "running" })], () => true);
    expect(out[0].comfyCfg!.status).toBe("running");
  });
  it("running 아닌 카드·비 comfy 카드는 그대로 — 변경 없으면 원본 배열 참조 유지", async () => {
    const cards = [
      mkComfy({ status: "done" }),
      { id: "t", kind: "text", x: 0, y: 0, text: "x" } as Scene["cards"][number],
    ];
    expect(settleComfyRunning(cards)).toBe(cards); // 동일 참조(불필요 리렌더 방지)
  });
});

describe("sceneRefFingerprint", () => {
  it("같은 refs 는 같은 지문(안정)", async () => {
    const refs = [{ file_path: "a", type: "image", name: "n", thumb: "t", source_gen_id: "g" }];
    expect(sceneRefFingerprint(refs)).toBe(sceneRefFingerprint([...refs]));
  });
  it("빈 값 정규화: name/thumb/source_gen_id 누락은 '' 로", async () => {
    const a = sceneRefFingerprint([{ file_path: "a", type: "image" }]);
    const b = sceneRefFingerprint([
      { file_path: "a", type: "image", name: "", thumb: "", source_gen_id: "" },
    ]);
    expect(a).toBe(b);
  });
  it("순서·내용이 다르면 지문 다름", async () => {
    const one = sceneRefFingerprint([{ file_path: "a", type: "image" }]);
    const two = sceneRefFingerprint([{ file_path: "b", type: "image" }]);
    expect(one).not.toBe(two);
  });
});

describe("parseSceneImport 방어(#3)", () => {
  const wrap = (cards: unknown[], extra: Record<string, unknown> = {}) =>
    JSON.stringify({
      format: SCENE_EXPORT_FORMAT,
      version: SCENE_EXPORT_VERSION,
      scene: { name: "t", cards, edges: [], ...extra },
    });

  it("2D cut links and Ref/Text positions round-trip; damaged cuts remain blocked", async () => {
    const { cutFixture } = await import("./comfyDynamicFixture");
    const { comfyContentKey } = await import("../src/lib/comfyWorkflow");
    const f = cutFixture(), cfg = { ...f.card.comfyCfg!, cutLinks: ["7|model.prompt"], insideLayout: {
      v: 1 as const, source: "manual" as const, contentKey: comfyContentKey(f.content), nodes: {}, inputs: { ref: { x: -50, y: 20 }, text: { x: -50, y: 100 } },
    } };
    const restored = parseSceneImport(wrap([{ ...f.card, comfyCfg: cfg }]));
    expect(restored.cards[0].comfyCfg).toMatchObject({ content: f.content, cutLinks: cfg.cutLinks, insideLayout: cfg.insideLayout });
    for (const cutLinks of [null, "bad", ["7|model"], ["7|model.prompt", false]]) {
      expect(parseSceneImport(wrap([{ ...f.card, comfyCfg: { ...cfg, cutLinks } }])).cards[0].comfyCfg?.cutLinks).toEqual(cutLinks);
    }
  });

  it("손상 카드 필드(refs/genIds/comfyCfg 비배열, 좌표 비수치)를 정규화한다", async () => {
    const snap = parseSceneImport(
      wrap([
        { id: "A", kind: "reference", x: "bad", y: null, refs: {}, genIds: {}, listOrder: {} },
        { id: "B", kind: "comfy", x: 10, y: 20, comfyCfg: { outputs: {}, params: "x", paramValues: [] } },
      ]),
    );
    const a = snap.cards.find((c) => c.id === "A")!;
    expect(a.x).toBe(0); // 비수치 → 0
    expect(a.y).toBe(0);
    expect(a.refs).toBeUndefined(); // 비배열 → 제거
    expect(a.genIds).toBeUndefined();
    expect(a.listOrder).toBeUndefined();
    const b = snap.cards.find((c) => c.id === "B")!;
    expect(b.comfyCfg!.outputs).toBeUndefined();
    expect(b.comfyCfg!.params).toBeUndefined();
    expect(b.comfyCfg!.paramValues).toBeUndefined();
    expect(b.x).toBe(10); // 정상값 보존
  });

  it("중복 카드 id 는 첫 것만 남긴다", async () => {
    const snap = parseSceneImport(
      wrap([
        { id: "A", kind: "text", x: 0, y: 0, text: "first" },
        { id: "A", kind: "text", x: 0, y: 0, text: "dup" },
      ]),
    );
    expect(snap.cards.map((c) => c.id)).toEqual(["A"]);
    expect(snap.cards[0].text).toBe("first");
  });

  it("손상 카메라는 무시(기본 뷰)", async () => {
    const ok = parseSceneImport(wrap([], { camera: { x: 1, y: 2, z: 3 } }));
    expect(ok.camera).toEqual({ x: 1, y: 2, z: 3 });
    const bad = parseSceneImport(wrap([], { camera: { x: "a", y: 2, z: 3 } }));
    expect(bad.camera).toBeUndefined();
  });

  it("Set 폴더 경로는 정규화하고 상위 경로 이동은 거부한다", async () => {
    const snap = parseSceneImport(
      wrap([
        {
          id: "SET-OK",
          kind: "set",
          x: 0,
          y: 0,
          setCfg: {
            folder: { projectId: " project-1 ", projectName: " 프로젝트 ", path: "ep001\\c0010" },
            tagsText: "night, final",
          },
        },
        {
          id: "SET-BAD",
          kind: "set",
          x: 10,
          y: 10,
          setCfg: {
            folder: { projectId: "project-1", path: "../secret" },
            tagsText: "safe-tag",
          },
        },
      ]),
    );
    expect(snap.cards.find((card) => card.id === "SET-OK")?.setCfg).toEqual({
      folder: { projectId: "project-1", projectName: "프로젝트", path: "ep001/c0010" },
      tagsText: "night, final",
    });
    expect(snap.cards.find((card) => card.id === "SET-BAD")?.setCfg).toEqual({ tagsText: "safe-tag" });
  });

  it("알 수 없는 카드 종류는 여전히 거부", async () => {
    expect(() => parseSceneImport(wrap([{ id: "X", kind: "bogus", x: 0, y: 0 }]))).toThrow();
  });
});

describe("씬 파일이 캔버스의 공간을 들고 다닌다", () => {
  // 남이 열었을 때 '그 공간에 등록된 프로젝트 폴더'에서 그림을 찾게 하려면 공간이 파일에 있어야
  // 한다(Jay 2026-09-28). 예전에는 공간 id 가 파일로 도는 것을 꺼려 일부러 뺐다.
  const base = (over: Partial<Scene> = {}): Scene =>
    ({ id: "s1", name: "씬", cards: [], edges: [], created_at: 1, ...over }) as Scene;

  it("내보낸 파일에 공간이 담기고, 다시 읽으면 그대로 돌아온다", async () => {
    const text = exportSceneText(base({ workspace: { id: "ws-1", name: "가" } }));
    expect(JSON.parse(text).scene.workspace).toEqual({ id: "ws-1", name: "가" });
    expect(parseSceneImport(text).workspace).toEqual({ id: "ws-1", name: "가" });
  });

  it("공간을 지정하지 않은 캔버스는 그대로 비어 있다", async () => {
    expect(parseSceneImport(exportSceneText(base())).workspace).toBeUndefined();
  });

  it("손상된 공간 값은 버린다 — 남이 만든 파일이다", async () => {
    const text = exportSceneText(base({ workspace: { id: "ws-1", name: "가" } }));
    const broken = JSON.parse(text);
    broken.scene.workspace = { id: 7, name: [] };
    expect(parseSceneImport(JSON.stringify(broken)).workspace).toBeUndefined();
  });

  // ★2026-09-29: 받은 공간은 '어느 폴더부터 찾을지' 힌트일 뿐이다. 탭의 공간(workspace)은 생성 크레딧이 빠지는
  //  곳이라, 거기 넣으면 남의 씬을 여는 것만으로 과금 공간이 바뀌거나 생성이 막혔다.
  it("받은 씬은 공간을 찾기 힌트로만 가진다 — 탭의 과금 공간은 비어 있다", async () => {
    installStorageMocks();
    try {
      const text = exportSceneText(base({ workspace: { id: "ws-1", name: "가" } }));
      const scene = await importScene(null, parseSceneImport(text));
      expect(scene.workspace).toBeUndefined();
      expect(scene.refWorkspaceHint).toEqual({ id: "ws-1", name: "가" });
      const saved = listScenes(null).find((s) => s.id === scene.id);
      expect(saved?.workspace).toBeUndefined();
      expect(saved?.refWorkspaceHint).toEqual({ id: "ws-1", name: "가" });
    } finally {
      delete (globalThis as { sessionStorage?: Storage }).sessionStorage;
    }
  });

  it("받은 씬을 다시 보내면 힌트가 이어지고, 탭에 고른 공간이 있으면 그것이 앞선다", async () => {
    const hinted = base({ refWorkspaceHint: { id: "ws-1", name: "가" } });
    expect(JSON.parse(exportSceneText(hinted)).scene.workspace).toEqual({ id: "ws-1", name: "가" });
    const both = base({ refWorkspaceHint: { id: "ws-1", name: "가" }, workspace: { id: "ws-2", name: "나" } });
    expect(JSON.parse(exportSceneText(both)).scene.workspace).toEqual({ id: "ws-2", name: "나" });
  });
});

describe("Comfy 안쪽 자리 저장 경계", () => {
  beforeEach(installStorageMocks);
  const content = '{"1":{"class_type":"A","inputs":{"seed":7}}}';
  const layout = { v: 1 as const, source: "comfyui" as const, contentKey: "saved-key", nodes: { "1": { x: 12, y: -30, w: 350, h: 200, collapsed: true as const } },
    groups: [{ title: "group", x: 0, y: -50, w: 500, h: 500, color: "#123" }] };
  const scene = (): Scene => ({ id: "layout-save", name: "자리", created_at: 1, cards: [{ id: "c", kind: "comfy", x: 0, y: 0,
    comfyCfg: { content, insideLayout: layout } }], edges: [] });

  it("씬 파일·전체 복원 검사는 같은 검사로 배치를 복사하고 손상 배치는 통째로 뺀다", () => {
    const original = scene();
    const file = parseSceneImport(exportSceneText(original));
    const restored = readStoredScene(JSON.parse(JSON.stringify(original)));
    expect(file.cards[0].comfyCfg!.insideLayout).toEqual(layout);
    expect(restored.cards[0].comfyCfg!.insideLayout).toEqual(layout);
    file.cards[0].comfyCfg!.insideLayout!.nodes["1"].x = 999;
    expect(original.cards[0].comfyCfg!.insideLayout!.nodes["1"].x).toBe(12);
    const bad = scene(); bad.cards[0].comfyCfg!.insideLayout = { ...layout, nodes: { "1": { x: Infinity, y: 0 } } };
    expect(readStoredScene(bad).cards[0].comfyCfg!.insideLayout).toBeUndefined();
    expect(parseSceneImport(exportSceneText(bad)).cards[0].comfyCfg!.insideLayout).toBeUndefined();
    expect(readStoredScene({ ...scene(), cards: [{ ...scene().cards[0], comfyCfg: { content, insideLayout: { ...layout, unknown: 1 } } }] })
      .cards[0].comfyCfg!.insideLayout).not.toHaveProperty("unknown");
  });

  it("씬 저장소의 직렬화·재열기와 백업/전체 복원 입구 뒤 배치를 보존한다(메모리 IDB 대체)", async () => {
    const { reloadSceneStoreForTest, initSceneStore } = await import("../src/lib/sceneStore");
    const { getAccountNamespace } = await import("../src/lib/accountScope");
    const { restoreCanvasDocuments } = await import("../src/features/canvas/api");
    setAccountScope("inside-layout-serialize");
    saveScenes(null, [scene()]); await settleSceneStoreForTest();
    expect(listPersistedScenes(null)[0].cards[0].comfyCfg!.insideLayout).toEqual(layout);
    await reloadSceneStoreForTest(); await initSceneStore(() => ({}), { state: "committed", generation: "layout-test" }, () => true);
    expect(listScenes(null)[0].cards[0].comfyCfg!.insideLayout).toEqual(layout);
    const restored = readStoredScene({ ...scene(), id: "full-restore" });
    expect(restoreCanvasDocuments(getAccountNamespace(), [restored]).ok).toBe(true);
    const backup = mergeScenesFromBackup(null, [{ ...scene(), id: "backup-restored" }]);
    expect(backup.ok).toBe(true); await settleSceneStoreForTest();
    expect(listPersistedScenes(null).find((item) => item.id === "full-restore")!.cards[0].comfyCfg!.insideLayout).toEqual(layout);
    expect(listPersistedScenes(null).find((item) => item.id === "backup-restored")!.cards[0].comfyCfg!.insideLayout).toEqual(layout);
    setAccountScope("");
  });
});

it("dot_paths_roundtrip_without_view_only_inputs_or_metadata", () => {
  const { card, ref, edges } = dynamicFixture();
  const value: Scene = { id: "dynamic-roundtrip", name: "dynamic", created_at: 1, cards: [card, ref], edges };
  const exported = exportSceneText(value);
  const restored = parseSceneImport(exported);
  expect(restored.edges).toEqual(edges);
  expect(restored.cards[0].comfyCfg?.inputRoles).toEqual({ "7|model.reference_images": "multimodal" });
  expect(exported).not.toContain("input_definitions");
  expect(exported).not.toContain("reference_images.image_1");
  const old = { ...value, cards: [{ ...card, comfyCfg: { content: card.comfyCfg!.content } }], edges: [] };
  expect(parseSceneImport(exportSceneText(old)).cards[0].comfyCfg?.inputBindingVersion).toBeUndefined();
});

it("v3 씬 저장·Export·Keep 왕복은 노드·소속·밖 선을 그대로 보존한다", async () => {
  const f = v3Fixture(), scene: Scene = { id: "v3-roundtrip", name: "V3", created_at: 1, cards: f.cards, edges: f.edges };
  const expected = f.card.comfyCfg;
  expect(readStoredScene(scene).cards[0].comfyCfg).toEqual(expected);
  for (const text of [exportSceneText(scene), exportSceneKeepText(scene, scene.name)]) {
    const restored = parseSceneImport(text);
    expect(restored.cards[0].comfyCfg).toEqual(expected);
    expect(restored.edges).toEqual(f.edges);
  }
  saveScenes(null, [scene]);
  await settleSceneStoreForTest();
  expect(listPersistedScenes(null).find(item => item.id === scene.id)!.cards[0].comfyCfg).toEqual(expected);
});

it("rename r1/r7 all labels including invalid originals survive storage, Export and Keep", async () => {
  const { namedV3Fixture } = await import("./comfyDynamicFixture"); const f = namedV3Fixture(), cfg = f.card.comfyCfg!;
  cfg.inputNodes!.push({ id: "bad", kind: "ref", x: 0, y: 0, label: 42 as unknown as string }, { id: "empty", kind: "text", x: 0, y: 0, label: "  " });
  const scene: Scene = { id: "rename-roundtrip", name: "names", created_at: 1, cards: f.cards, edges: f.edges }, expected = structuredClone(cfg);
  expect(readStoredScene(scene).cards[0].comfyCfg).toEqual(expected);
  for (const text of [exportSceneText(scene), exportSceneKeepText(scene, scene.name)]) expect(parseSceneImport(text).cards[0].comfyCfg).toEqual(expected);
  saveScenes(null, [scene]); await settleSceneStoreForTest();
  expect(listPersistedScenes(null).find(item => item.id === scene.id)!.cards[0].comfyCfg).toEqual(expected); expect(cfg).toEqual(expected);
});
