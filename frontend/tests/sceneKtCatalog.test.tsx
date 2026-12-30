// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { KtCard } from "../src/components/scene/cards/KtCard";
import { setAccountScope, setConnectionKey } from "../src/lib/accountScope";
import { KT_OPTIONS_FEATURE, setHubFeatures } from "../src/lib/hubFeatures";
import { ktCatalogNow, subscribeKtCatalog, watchKtCatalog } from "../src/lib/ktApi";
import type { KtCatalog } from "../src/lib/sceneKt";

const url = "http://10.44.12.1:8080/projects/1/sequences/1/shots/";
const shots = [1, 2].map(id => ({ url: url + id, names: ["MV", "SQ", "컷" + id] }));
const initial: KtCatalog = { shots: shots.slice(0, 1), models: [] };
const reply = (data: KtCatalog) => new Response(JSON.stringify(data));
const request = vi.fn(async () => reply(initial));
const focus = () => window.dispatchEvent(new Event("focus"));
const visible = () => document.dispatchEvent(new Event("visibilitychange"));
const tick = (ms = 0) => vi.advanceTimersByTimeAsync(ms);
const stops: (() => void)[] = [];

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", request.mockReset().mockImplementation(async () => reply(initial)));
  setHubFeatures([KT_OPTIONS_FEATURE]);
  setAccountScope("A");
  setConnectionKey("first", true);
});

afterEach(() => {
  stops.splice(0).forEach(stop => stop());
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it("카드를 열어 둔 채 복귀하면 새 샷이 고르기에 나온다", async () => {
  const host = document.createElement("div"), root = createRoot(host);
  stops.push(() => act(() => root.unmount()));
  const card = { id: "kt", kind: "kt", x: 0, y: 0, ktCfg: { targetId: url + 1 } } as const;
  await act(async () => {
    root.render(<KtCard card={card} sceneId="s" cardsById={new Map([[card.id, card]])}
      edges={[]} laneDelta={() => 0} open onConfig={() => {}} />);
  });
  const options = () => host.querySelector('select[aria-label="샷"]')?.textContent;
  expect(options()).toContain("컷1");
  expect(options()).not.toContain("컷2");
  request.mockImplementation(async () => reply({ shots, models: [] }));
  await act(async () => { visible(); focus(); });
  expect(options()).toContain("컷2");
  expect(request).toHaveBeenCalledTimes(2);
});

it("여러 칸이 한 주기를 공유하고 숨김과 마지막 닫기에서 멈춘다", async () => {
  const close = watchKtCatalog();
  const last = watchKtCatalog();
  await tick();
  expect(request).toHaveBeenCalledTimes(1);
  focus();
  await tick(30_000);
  expect(request).toHaveBeenCalledTimes(3);
  close();
  const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
  visible();
  await tick(30_000);
  expect(request).toHaveBeenCalledTimes(3);
  hidden.mockReturnValue(false);
  focus();
  visible();
  await tick();
  expect(request).toHaveBeenCalledTimes(4);
  last();
  watchKtCatalog()();
  await tick(60_000);
  focus();
  visible();
  expect(request).toHaveBeenCalledTimes(4);
});

it("30초 지나 다시 열 때 조회가 실패해도 앞 목록을 유지한다", async () => {
  const close = watchKtCatalog();
  await tick();
  close();
  const previous = ktCatalogNow();
  await tick(31_000);
  request.mockResolvedValueOnce(new Response("{}", { status: 502 }));
  stops.push(watchKtCatalog());
  await tick();
  expect(request).toHaveBeenCalledTimes(2);
  expect(ktCatalogNow()).toBe(previous);
  expect(ktCatalogNow()).toEqual(initial);
});

it("읽는 중 복귀하면 끝난 뒤 한 번 더 읽고 닫으면 예약도 취소한다", async () => {
  for (const closed of [false, true]) {
    setConnectionKey("first", true);
    request.mockClear();
    let finish!: (response: Response) => void;
    request.mockImplementationOnce(() => new Promise<Response>(resolve => { finish = resolve; }));
    const close = watchKtCatalog();
    focus();
    visible();
    expect(request).toHaveBeenCalledTimes(1);
    if (closed) close();
    finish(reply(initial));
    await tick();
    expect(request).toHaveBeenCalledTimes(closed ? 1 : 2);
    if (!closed) close();
  }
});

it("첫 실패만 null이고 같은 내용과 재조회 실패는 앞 객체를 지키며 모델 변경과 빈 목록은 알린다", async () => {
  const notify = vi.fn();
  request.mockRejectedValueOnce(new Error());
  stops.push(subscribeKtCatalog(notify), watchKtCatalog());
  await tick();
  expect(ktCatalogNow()).toBeNull();
  await tick(30_000);
  const before = ktCatalogNow();
  expect(before).toEqual(initial);
  await tick(30_000);
  expect(ktCatalogNow()).toBe(before);
  request.mockRejectedValueOnce(new Error());
  await tick(30_000);
  expect(ktCatalogNow()).toBe(before);
  expect(notify).toHaveBeenCalledTimes(2);
  request.mockResolvedValueOnce(reply({ shots: initial.shots, models: [{ id: "m", blocked: false, ratios: [], resolutions: [] }] }));
  await tick(30_000);
  expect(ktCatalogNow()?.models[0].id).toBe("m");
  request.mockResolvedValueOnce(reply({ shots: [], models: [] }));
  await tick(30_000);
  expect(ktCatalogNow()?.shots).toEqual([]);
  expect(notify).toHaveBeenCalledTimes(4);
});

it("A→B→A의 첫 응답이 새 요청을 풀지 않고 같은 계정의 연결 변경도 목록을 비운다", async () => {
  let finish!: (response: Response) => void;
  request.mockImplementationOnce(() => new Promise<Response>(resolve => { finish = resolve; }))
    .mockResolvedValueOnce(reply(initial));
  stops.push(watchKtCatalog());
  setAccountScope("B");
  await tick();
  expect(ktCatalogNow()).toEqual(initial);
  let latest!: (response: Response) => void;
  request.mockImplementationOnce(() => new Promise<Response>(resolve => { latest = resolve; }));
  setAccountScope("A");
  finish(reply(initial));
  await tick();
  expect(ktCatalogNow()).toBeUndefined();
  stops.push(watchKtCatalog());
  expect(request).toHaveBeenCalledTimes(3);
  latest(reply({ shots, models: [] }));
  await tick();
  expect(ktCatalogNow()?.shots).toHaveLength(2);
  setConnectionKey("second");
  expect(ktCatalogNow()).toBeUndefined();
  await tick();
  expect(ktCatalogNow()).toEqual(initial);
});
