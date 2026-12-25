// @vitest-environment jsdom
// 카드의 ↻ 는 "재생성 하시겠습니까?"에 확인했을 때만 재생성한다(Jay 2026-12-25).
import { readFileSync } from "node:fs";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { APP_EVENTS } from "../src/lib/appEvents";
import { useConfirmRegenerate } from "../src/lib/useConfirmRegenerate";

let host: HTMLDivElement;
let root: Root;
let press: (id: string, target?: string) => Promise<void>;
let busy = false;
const run = vi.fn(async (_id: string, _target?: string) => {});

function Host({ page = "p1" }: { page?: string }) {
  press = useConfirmRegenerate("team", "w1", page)(run, () => (busy ? "막는 까닭" : null));
  return null;
}
const box = () => document.querySelector<HTMLElement>(".host-exit-confirm");
const button = (name: string) => [...box()!.querySelectorAll("button")].find((b) => b.textContent === name)!;
const settle = () => act(async () => { for (let i = 0; i < 6; i += 1) await Promise.resolve(); });

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  run.mockClear();
  busy = false;
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  act(() => root.render(<Host />));
});
afterEach(async () => {
  while (box()) await act(async () => { box()!.querySelector<HTMLButtonElement>("button")!.click(); });
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

it("묻는 동안은 보내지 않고, [재생성]을 누르면 누른 카드 그대로 한 번 보낸다", async () => {
  act(() => { void press("g1", "card-b"); });
  expect(box()!.textContent).toContain("재생성 하시겠습니까?");
  await settle();
  expect(run).not.toHaveBeenCalled();
  await act(async () => { button("재생성").click(); });
  await settle();
  expect(run.mock.calls).toEqual([["g1", "card-b"]]);
  expect(box()).toBeNull();
});

it("[취소]와 Esc 는 보내지 않고, 그 뒤 다시 누르면 다시 묻는다", async () => {
  act(() => { void press("g1"); });
  await act(async () => { button("취소").click(); });
  act(() => { void press("g1"); });
  await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); });
  await settle();
  expect(box()).toBeNull();
  expect(run).not.toHaveBeenCalled();
  act(() => { void press("g1"); });
  expect(box()).not.toBeNull();
});

it("묻는 동안의 겹친 누름은 창도 요청도 더 만들지 않는다", async () => {
  act(() => { void press("g1"); void press("g1"); });
  await act(async () => { button("재생성").click(); });
  await settle();
  expect(box()).toBeNull();
  expect(run).toHaveBeenCalledTimes(1);
});

it("묻는 동안 페이지가 바뀌면 옛 답으로 보내지 않는다", async () => {
  act(() => { void press("g1"); });
  act(() => root.render(<Host page="p2" />));
  await act(async () => { button("재생성").click(); });
  await settle();
  expect(run).not.toHaveBeenCalled();
});

it("막을 까닭(앞 요청이 나가 있음·Comfy 결과)이 있으면 묻지 않고 알리기만 한다 — 묻는 사이 끝나 한 장 더 결제되지 않게", async () => {
  const notes: string[] = [];
  const note = (event: Event) => { notes.push((event as CustomEvent<string>).detail); };
  window.addEventListener(APP_EVENTS.flash, note);
  busy = true;
  await act(async () => { await press("g1"); });
  window.removeEventListener(APP_EVENTS.flash, note);
  expect(box()).toBeNull();
  expect(run).not.toHaveBeenCalled();
  expect(notes).toEqual(["막는 까닭"]);
});

// 화면에 이어 붙인 자리 — 새 화면이 묻지 않는 함수를 바로 넘기면 여기서 걸린다.
it("App 과 Comfy 카드의 ↻ 는 모두 묻는 함수를 받는다", () => {
  const app = readFileSync("src/App.tsx", "utf8");
  expect([...app.matchAll(/onRegenerate=\{(\w+)\}/g)].map((m) => m[1])).toEqual(["askRegenerate", "askSceneRegenerate", "askRegenerate"]);
  expect([...app.matchAll(/onImport=\{(\w+)\}/g)].map((m) => m[1])).toEqual(["askImport"]);
  expect(app).toContain("onRegenerate: askRegenerate, onSceneRegenerate: askSceneRegenerate, onImport: askImport");
  const comfy = readFileSync("src/components/scene/cards/ComfyCard.tsx", "utf8");
  expect(comfy).toMatch(/onRegenerate=\{\(\) => \{\s*void actions\.rerunComfy\?\.\(card\.id\);/);
  // Comfy 결과 묶음 창의 ↻ 도 그 카드를 다시 실행한다 — 일반 생성 카드를 찾다 멈추던 것
  const board = readFileSync("src/components/scene/SceneBoard.tsx", "utf8");
  expect(board).toContain('onRegenerate: variantView.card.kind === "comfy" ? () => rerunComfy(variantView.card.id) : onRegenerate');
});
