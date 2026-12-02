// @vitest-environment jsdom
// flush 영수증의 확인용 전체 비교는 confirmed 를 읽을 때만 — 카메라 저장 전 확정처럼 결과를 버리는 호출이 저장마다 씬 사본 두 벌·JSON 두 벌을 만들어
//  2,000장·CPU 4배 GPU 판의 조작 사이 프레임을 100ms 넘게 붙잡았다(12-02 실측). 실제 sceneStore 큐(jsdom 메모리 IO)를 쓴다.
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { canvasTarget, createCanvasDocumentPort } from "../src/features/canvas/api";
import { listPersistedScenes, saveScenes, updateScene, type Scene } from "../src/lib/scenes";
import { delaySceneStoreWritesForTest, failSceneStoreWritesForTest, settleSceneStoreForTest } from "../src/lib/sceneStore";

const reads = vi.hoisted(() => ({ persisted: 0, working: 0 }));
// 확인 비교가 도는지 = 확정본 목록을 읽는지로 본다(session.ts 의 비교만 이 시험에서 확정본을 읽는다). 작업본 목록 읽기(listScenes)는 씬 사본을 만든다.
vi.mock("../src/lib/scenes", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/lib/scenes")>();
  return { ...actual,
    listPersistedScenes: (projectId: string | null) => { reads.persisted++; return actual.listPersistedScenes(projectId); },
    listScenes: (projectId: string | null) => { reads.working++; return actual.listScenes(projectId); } };
});

const initial: Scene = { id: "scene", name: "Scene", created_at: 1, cards: [{ id: "card", kind: "text", x: 0, y: 0, text: "before" }], edges: [] };
const typed = () => { updateScene(null, "scene", { cards: [{ ...initial.cards[0], text: "typed" }] }); };
const port = (flushPending: () => void = () => {}) => createCanvasDocumentPort({ flushPending });
const settled = async () => { await settleSceneStoreForTest(); await new Promise(resolve => setTimeout(resolve, 0)); };
beforeEach(async () => {
  localStorage.clear(); sessionStorage.clear();
  saveScenes(null, [initial]); await settleSceneStoreForTest();
  reads.persisted = 0; reads.working = 0;
});
afterEach(async () => { delaySceneStoreWritesForTest(0); failSceneStoreWritesForTest(false); await settleSceneStoreForTest(); });

it("confirmed 를 읽지 않으면 확정 뒤에도 확인 비교가 없다 — 밀린 편집은 그대로 저장된다", async () => {
  delaySceneStoreWritesForTest(20);
  const receipt = port(typed).flush(canvasTarget("scene"));
  expect(receipt.queued).toBe(true);
  await settled();
  expect(reads.persisted).toBe(0);
  expect(listPersistedScenes(null)[0].cards[0].text).toBe("typed");
});

it("밀린 편집이 없을 때(카메라 저장 전 확정)도 — 곧바로 확정되지만 읽지 않으면 비교하지 않고, 존재 확인도 씬 사본을 만들지 않는다", async () => {
  const receipt = port().flush(canvasTarget("scene"));
  expect(receipt.queued).toBe(true);
  expect(port().flush(canvasTarget("missing")).queued).toBe(false); // 없는 씬은 지금처럼 접수 안 됨
  await settled();
  expect([reads.persisted, reads.working]).toEqual([0, 0]);
});

it("읽으면 지금처럼 확정 뒤 작업본 = 확정본이면 true · 한 번 만든 약속을 다시 준다", async () => {
  delaySceneStoreWritesForTest(20);
  const receipt = port(typed).flush(canvasTarget("scene"));
  const confirmed = receipt.confirmed;
  expect(receipt.confirmed).toBe(confirmed);
  expect(await confirmed).toBe(true);
  expect(reads.persisted).toBe(1);
});

it("저장이 실패하면 false — 비교하지 않는다", async () => {
  failSceneStoreWritesForTest(true);
  const receipt = port(typed).flush(canvasTarget("scene"));
  expect(await receipt.confirmed).toBe(false);
  expect(reads.persisted).toBe(0);
});
