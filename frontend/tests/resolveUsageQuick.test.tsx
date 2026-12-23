// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { clearResolveUsage, refreshResolveUsage, refreshTeamUsage, useResolveUsageKeys } from "../src/lib/resolveUsage";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type Pair = [string, string];
const A: Pair = ["p", "a"];
let local: { keys: Pair[]; removed?: Pair[] };
let team: { keys: Pair[]; mine?: Pair[] };
let root: Root;
let host: HTMLElement;

function Consumer() {
  return <span>{[...useResolveUsageKeys()].join()}</span>;
}
const readLocal = () => act(async () => { await refreshResolveUsage(); });
const readTeam = () => act(async () => { await refreshTeamUsage(true); });
const shown = () => host.textContent === '["p","a"]';

beforeEach(async () => {
  vi.useFakeTimers();
  local = { keys: [A] };
  team = { keys: [A], mine: [A] };
  vi.stubGlobal("fetch", async (url: string) => new Response(JSON.stringify(
    url.endsWith("capabilities") ? { resolve_usage_v1: 1 } : url.startsWith("/api/share") ? team : local)));
  host = document.createElement("div");
  root = createRoot(host);
  await act(async () => root.render(<Consumer />));
  await readLocal();
  await readTeam();
  expect(shown()).toBe(true);
});

afterEach(() => {
  act(() => root.unmount());
  clearResolveUsage();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("hides my own old team report right after a removal and stays hidden until the report is fixed", async () => {
  local = { keys: [], removed: [A] };
  await readLocal();
  expect(shown()).toBe(false);
  local = { keys: [], removed: [] }; // 기록은 끝났고 팀 보고는 아직이다
  await readLocal();
  await readTeam();
  expect(shown()).toBe(false);
  team = { keys: [], mine: [] };
  await readTeam();
  team = { keys: [A], mine: [] }; // 이제 다른 사람이 쓴다
  await readTeam();
  expect(shown()).toBe(true);
});

it("does not hide again for the same removal after someone else used it in between", async () => {
  local = { keys: [], removed: [A] };
  await readLocal();
  act(() => { vi.advanceTimersByTime(15_000); });
  team = { keys: [A], mine: [] };
  await readTeam();
  team = { keys: [A], mine: [A] };
  await readTeam();
  await readLocal();
  expect(shown()).toBe(true);
});

it("keeps the mark when someone else uses it or the server cannot tell", async () => {
  for (const mine of [[], undefined]) {
    team = { keys: [A], mine };
    await readTeam();
    local = { keys: [], removed: [A] };
    await readLocal();
    expect(shown()).toBe(true);
  }
});

it("shows the mark again when it is put back or the report never arrives", async () => {
  local = { keys: [], removed: [A] };
  await readLocal();
  local = { keys: [A], removed: [] };
  await readLocal();
  expect(shown()).toBe(true);
  local = { keys: [], removed: [] };
  await readLocal();
  expect(shown()).toBe(true); // 다시 넣은 것이 가림을 풀었다
  local = { keys: [], removed: [A] };
  await readLocal();
  expect(shown()).toBe(false);
  act(() => { vi.advanceTimersByTime(15_000); });
  expect(shown()).toBe(true);
  await readLocal(); // 같은 빼기 신호가 다시 와도 또 가리지 않는다
  expect(shown()).toBe(true);
  local = { keys: [A], removed: [] };
  await readLocal();
  local = { keys: [], removed: [A] }; // 다시 넣고 새로 뺐다
  await readLocal();
  expect(shown()).toBe(false);
});
