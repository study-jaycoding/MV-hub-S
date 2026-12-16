// 시험마다 씬 저장소를 비운다.
//
// 씬은 IndexedDB(sceneStore)에 있고, 그 모듈은 읽기를 동기로 주기 위해 **모듈 수준 캐시**를 들고 있다.
// 비우지 않으면 앞 시험이 저장한 씬이 다음 시험으로 새어, 시험 순서에 따라 결과가 달라진다.
// (종전에는 저장소가 localStorage 라 시험이 각자 쓰는 storage mock 으로 자연히 격리됐다.)
import { afterEach, beforeEach } from "vitest";
import { resetSceneStoreForTest } from "../src/lib/sceneStore";
import { setGpuModeDefaultForTest } from "../src/lib/theme";

// 정적 import는 각 시험의 http·소켓 대역 설치보다 먼저 실제 모듈을 고정한다.
async function resetSocket() {
  const socket = await import("../src/lib/progressSocket");
  if ("resetProgressSocketForTests" in socket) socket.resetProgressSocketForTests();
}

beforeEach(async () => {
  await resetSocket();
  resetSceneStoreForTest();
  // GPU 모드 기본 ON(12-14) 전에 쓰인 시험이 많다 — 표식 없는 시험은 옛 기본(OFF)으로. 기본 ON 은 그 시험이 켜서 본다.
  setGpuModeDefaultForTest(false);
});

afterEach(resetSocket);
