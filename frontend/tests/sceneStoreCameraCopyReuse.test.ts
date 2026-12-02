// @vitest-environment jsdom
// 카메라만 바뀐 씬은 읽기 사본을 다시 글자화하지 않는다(12-02) — 2,000장 씬을 주기 읽기(Comfy 복구·자산 참조 점검)마다 통째 왕복했다.
// 실제 sceneStore 큐(jsdom 메모리 IO)를 쓴다. 재사용 사본의 JSON 글자는 통째 왕복과 같아야 한다(키 순서·undefined 정규화 포함).
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { listPersistedScenes, listPersistedSceneTexts, listScenes, saveScenes, updateScene, updateSceneCamera, type Scene } from "../src/lib/scenes";
import { delaySceneStoreWritesForTest, settleSceneStoreForTest } from "../src/lib/sceneStore";

const card = (id: string, x: number) => ({ id, kind: "text" as const, x, y: 0, text: id });
const base: Scene = { id: "s", name: "S", created_at: 1, camera: { z: 1, x: 0, y: 0 }, cards: [card("a", 0), card("b", 200)], edges: [] };
// 같은 내용을 통째로 왕복한 글자 — 저장소가 {...s, camera} 로 만든 원본과 같은 키 순서로 짓는다
const roundTrip = (scene: object) => JSON.stringify(JSON.parse(JSON.stringify(scene)));
const sceneStringified = (spy: { mock: { calls: unknown[][] } }) => spy.mock.calls.filter(([value]) => !!value && typeof value === "object" && "cards" in (value as object)).length;
beforeEach(async () => { localStorage.clear(); sessionStorage.clear(); saveScenes(null, [base]); await settleSceneStoreForTest(); });
afterEach(async () => { vi.restoreAllMocks(); delaySceneStoreWritesForTest(0); await settleSceneStoreForTest(); });

it("카메라만 쓰면 다음 읽기가 그 씬을 글자화하지 않고 옛 사본의 카드 배열을 그대로 쓴다 — 글자는 통째 왕복과 같고 얼어 있다", () => {
  const before = listScenes(null)[0];
  updateSceneCamera(null, "s", { z: 2, x: 5, y: 6 });
  const spy = vi.spyOn(JSON, "stringify");
  const after = listScenes(null)[0];
  expect(sceneStringified(spy)).toBe(0);
  spy.mockRestore();
  expect(after).not.toBe(before);
  expect(after.cards).toBe(before.cards);
  expect(after.camera).toEqual({ z: 2, x: 5, y: 6 });
  expect(JSON.stringify(after)).toBe(roundTrip({ ...base, camera: { z: 2, x: 5, y: 6 } }));
  if (import.meta.env.DEV) { expect(Object.isFrozen(after)).toBe(true); expect(Object.isFrozen(after.camera)).toBe(true); }
  expect(listScenes(null)[0]).toBe(after); // 같은 원본은 같은 사본
});

it("카메라가 처음 생기거나·없어지거나·안에 NaN·undefined 가 있어도 통째 왕복 글자와 같다", async () => {
  const { camera: _drop, ...noCamera } = base;
  saveScenes(null, [noCamera as Scene]); await settleSceneStoreForTest();
  const first = listScenes(null)[0];
  updateSceneCamera(null, "s", { z: 3, x: 1, y: 2 }); // 키가 맨 뒤에 생긴다
  const added = listScenes(null)[0];
  expect(added.cards).toBe(first.cards);
  expect(JSON.stringify(added)).toBe(roundTrip({ ...noCamera, camera: { z: 3, x: 1, y: 2 } }));
  updateSceneCamera(null, "s", { z: Number.NaN, x: 4, y: undefined } as unknown as Scene["camera"]);
  const odd = listScenes(null)[0];
  expect(JSON.stringify(odd)).toBe(roundTrip({ ...noCamera, camera: { z: null, x: 4 } }));
  updateScene(null, "s", { camera: undefined }); // 카메라 제거(키는 남고 값만 undefined) — 왕복에선 빠진다
  const removed = listScenes(null)[0];
  expect(removed.cards).toBe(first.cards);
  expect("camera" in removed).toBe(false);
  expect(JSON.stringify(removed)).toBe(roundTrip(noCamera));
});

it("카드가 바뀌면 통째 사본(새 배열) — 그 뒤 카메라만 바뀌면 새 카드 배열 기준으로 다시 재사용한다", () => {
  const before = listScenes(null)[0];
  updateScene(null, "s", { cards: [card("a", 10), card("b", 200)] });
  const moved = listScenes(null)[0];
  expect(moved.cards).not.toBe(before.cards);
  expect(moved.cards[0].x).toBe(10);
  updateSceneCamera(null, "s", { z: 2, x: 0, y: 0 });
  const zoomed = listScenes(null)[0];
  expect(zoomed.cards).toBe(moved.cards);
  expect(JSON.stringify(zoomed)).toBe(roundTrip({ ...base, cards: [card("a", 10), card("b", 200)], camera: { z: 2, x: 0, y: 0 } }));
});

it("이름 같은 다른 칸이 함께 바뀌면 재사용하지 않는다", () => {
  const before = listScenes(null)[0];
  updateScene(null, "s", { name: "S2", camera: { z: 5, x: 0, y: 0 } });
  const after = listScenes(null)[0];
  expect(after.name).toBe("S2");
  expect(JSON.stringify(after)).toBe(roundTrip({ ...base, name: "S2", camera: { z: 5, x: 0, y: 0 } }));
  expect(after.cards).not.toBe(before.cards); // 통째 사본
});

it("작업본·확정본을 엇갈려 읽어도 섞이지 않고, 확정본 글자(DB 미러)는 그 원본 글자를 한 번 만들어 다시 준다", async () => {
  delaySceneStoreWritesForTest(20);
  listPersistedScenes(null); listScenes(null);
  updateSceneCamera(null, "s", { z: 4, x: 1, y: 1 });
  expect(listScenes(null)[0].camera).toEqual({ z: 4, x: 1, y: 1 });
  expect(listPersistedScenes(null)[0].camera).toEqual({ z: 1, x: 0, y: 0 }); // 아직 확정 전
  expect(listScenes(null)[0].camera).toEqual({ z: 4, x: 1, y: 1 });
  await settleSceneStoreForTest();
  const persisted = listPersistedScenes(null)[0];
  expect(persisted.camera).toEqual({ z: 4, x: 1, y: 1 });
  const [text] = listPersistedSceneTexts(null);
  expect(text.text).toBe(JSON.stringify(persisted));
  expect(text.text).toBe(roundTrip({ ...base, camera: { z: 4, x: 1, y: 1 } }));
  const spy = vi.spyOn(JSON, "stringify");
  expect(listPersistedSceneTexts(null)[0].text).toBe(text.text);
  expect(sceneStringified(spy)).toBe(0); // 한 번 만든 글자를 다시 준다
});

it("다른 버킷(프로젝트)의 같은 id 씬과 섞이지 않는다", async () => {
  saveScenes("p1", [{ ...base, name: "P1" }]); await settleSceneStoreForTest();
  listScenes("p1"); listScenes(null);
  updateSceneCamera(null, "s", { z: 7, x: 0, y: 0 });
  expect(listScenes(null)[0].camera).toEqual({ z: 7, x: 0, y: 0 });
  expect(listScenes("p1")[0]).toMatchObject({ name: "P1", camera: { z: 1, x: 0, y: 0 } });
});

it("자기 칸 '__proto__' 가 든 씬도 왕복과 같은 글자·자기 칸으로 짓는다", async () => {
  const odd = JSON.parse(`{"id":"s","name":"S","created_at":1,"__proto__":{"k":1},"camera":{"z":1,"x":0,"y":0},"cards":[],"edges":[]}`) as Scene;
  saveScenes(null, [odd]); await settleSceneStoreForTest();
  const first = listScenes(null)[0];
  updateSceneCamera(null, "s", { z: 2, x: 0, y: 0 });
  const after = listScenes(null)[0];
  const own = (scene: Scene) => Object.getOwnPropertyDescriptor(scene, "__proto__")?.value as unknown;
  expect([own(first), own(after)]).toEqual([{ k: 1 }, { k: 1 }]); // 저장·사본 모두 자기 칸으로 남는다(Codex 리뷰 — 빠지면 양쪽 false 로 통과하던 단언)
  expect(after.cards).toBe(first.cards); // 재사용 길을 탔다
  expect(JSON.stringify(after)).toBe(JSON.stringify(first).replace('"camera":{"z":1,', '"camera":{"z":2,'));
});
