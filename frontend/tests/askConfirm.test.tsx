// @vitest-environment jsdom
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { act, useRef } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { askConfirm, askNotice } from "../src/lib/askConfirm";
import { useOverlayDismiss } from "../src/lib/useOverlayDismiss";
import { useGenerationTrashActions } from "../src/lib/useGenerationTrashActions";
import { api } from "../src/api";
import { setAuthToken } from "../src/lib/http";

const box = () => document.querySelector<HTMLElement>(".host-exit-confirm")!;
const buttons = () => [...box().querySelectorAll("button")];
const key = (key: string) => document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
let opener: HTMLButtonElement;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  opener = document.createElement("button");
  document.body.append(opener);
  opener.focus();
});
afterEach(() => {
  while (box()) act(() => { buttons()[0].click(); });
  opener.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it.each(["확인", "취소", "Escape", "바깥", "Enter"])("%s 동작과 키 격리·초점 복귀", async action => {
  let answer!: Promise<boolean>;
  act(() => { answer = askConfirm("첫 줄\n다음 줄", { title: "제목", confirmLabel: "삭제", danger: true }); });
  expect(box().getAttribute("aria-label")).toBe("제목");
  expect(box().querySelector(".host-exit-text")!.textContent).toBe("첫 줄\n다음 줄");
  expect(readFileSync("src/styles/prompt-dock.css", "utf8")).toMatch(/\.host-exit-text\s*\{[^}]*white-space:\s*pre-line/);
  expect(document.activeElement).toBe(buttons()[0]);
  expect(buttons()[0].classList.contains("danger")).toBe(true);
  const behind = vi.fn();
  window.addEventListener("keydown", behind);
  try {
    act(() => {
      if (action === "바깥") document.querySelector(".scene-del-catcher")!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
      else if (action === "확인" || action === "취소") buttons()[action === "확인" ? 0 : 1].click();
      else key(action);
    });
    expect(await answer).toBe(action === "확인" || action === "Enter");
    expect(behind).not.toHaveBeenCalled();
    expect(box()).toBeNull();
    expect(document.activeElement).toBe(opener);
  } finally { window.removeEventListener("keydown", behind); }
});

it("연속 요청은 순서대로 한 창씩만 보이고 알림에는 확인 한 개만 남는다", async () => {
  let first!: Promise<boolean>, second!: Promise<void>;
  const count = document.body.childElementCount;
  act(() => { first = askConfirm("먼저"); second = askNotice("나중"); });
  expect(document.querySelectorAll('[role="alertdialog"]')).toHaveLength(1);
  expect(box().textContent).toContain("먼저");
  expect(box().textContent).not.toContain("나중");
  act(() => { buttons()[1].click(); });
  expect(await first).toBe(false);
  expect(box().textContent).toContain("나중");
  expect(buttons().map(b => b.textContent)).toEqual(["확인"]);
  act(() => { key("Enter"); });
  expect(await second).toBeUndefined();
  expect(document.activeElement).toBe(opener);
  expect(document.body.childElementCount).toBe(count);
});

it.each(["선택", "공간", "계정", "닫힘", "그대로", "같은 선택 다시 읽힘"])("휴지통 영구 삭제 확인 중 %s — 두 번 눌러도 한 번만 묻고 유효한 대상만 지운다", async change => {
  const purge = vi.spyOn(api, "purgeTrashed").mockResolvedValue(undefined as never);
  const host = document.createElement("div");
  const root = createRoot(host);
  const clear = vi.fn();
  let remove!: () => Promise<void>;
  function Trash({ scope, selected }: { scope: string; selected: Set<string> }) {
    remove = useGenerationTrashActions({ selected, scopeKey: scope, boardSelected: [], setBoardSelected: vi.fn(),
      reload: async () => {}, bumpBoard: vi.fn(), flash: vi.fn(), clearSelect: clear }).bulkPurge;
    return null;
  }
  const selected = new Set(["first"]);
  act(() => root.render(<Trash scope="a" selected={selected} />));
  let done!: Promise<void[]>;
  act(() => { done = Promise.all([remove(), remove()]); });
  expect(buttons()[0].textContent).toBe("영구 삭제");
  expect(purge).not.toHaveBeenCalled();
  if (change === "선택") act(() => root.render(<Trash scope="a" selected={new Set(["second"])} />));
  if (change === "같은 선택 다시 읽힘") act(() => root.render(<Trash scope="a" selected={new Set(selected)} />));
  if (change === "공간") act(() => root.render(<Trash scope="b" selected={selected} />));
  if (change === "계정") { setAuthToken("test"); setAuthToken(null); }
  if (change === "닫힘") act(() => root.unmount());
  const same = change === "그대로" || change === "같은 선택 다시 읽힘";
  await act(async () => { buttons()[0].click(); });
  // 화면은 그대로인데 대상만 바뀌었으면 말없이 끝내지 않는다. 계정이 바뀌었거나 화면이 사라졌으면 조용히 버린다.
  expect(box()?.textContent.includes("실행하지 않았습니다") ?? false).toBe(change === "선택" || change === "공간");
  if (box()) act(() => { buttons()[0].click(); });
  expect(box()).toBeNull();
  await done;
  expect(purge.mock.calls.map(call => call[0])).toEqual(same ? ["first"] : []);
  expect(clear).toHaveBeenCalledTimes(same ? 1 : 0);
  if (change !== "닫힘") act(() => root.unmount());
});

it("씬 결과 삭제를 묻는 동안 고른 것이 바뀌면 지우지 않고 까닭을 알린다", async () => {
  const trash = vi.spyOn(api, "deleteGeneration").mockResolvedValue({} as never);
  const flash = vi.fn();
  const root = createRoot(document.createElement("div"));
  let remove!: ReturnType<typeof useGenerationTrashActions>["deleteReturningIds"];
  const selected = new Set<string>();
  function Trash() {
    remove = useGenerationTrashActions({ selected, scopeKey: "a", boardSelected: [], setBoardSelected: vi.fn(),
      reload: async () => {}, bumpBoard: vi.fn(), flash, clearSelect: vi.fn() }).deleteReturningIds;
    return null;
  }
  act(() => root.render(<Trash />));
  let done!: Promise<string[]>;
  act(() => { done = remove([{ id: "one" }] as never, () => false); });
  await act(async () => { buttons()[0].click(); });
  expect(await done).toEqual([]);
  expect(trash).not.toHaveBeenCalled();
  expect(flash).toHaveBeenCalledWith(expect.stringContaining("실행하지 않았습니다"));
  act(() => root.unmount());
});

it("S 메뉴는 전파를 막는 손잡이에도 닫히며 연 단추와 메뉴 안은 제외한다", () => {
  const close = vi.fn();
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  function Menu() {
    const ignore = useRef(opener);
    const menu = useOverlayDismiss(close, ignore);
    return <div ref={menu} />;
  }
  act(() => root.render(<Menu />));
  const press = (el: HTMLElement) => el.dispatchEvent(new Event("pointerdown", { bubbles: true }));
  press(opener);
  press(container.firstElementChild as HTMLElement);
  expect(close).not.toHaveBeenCalled();
  const handle = document.createElement("div");
  document.body.append(handle);
  handle.addEventListener("pointerdown", e => e.stopPropagation());
  press(handle);
  expect(close).toHaveBeenCalledOnce();
  act(() => root.unmount());
  container.remove();
  handle.remove();
});

it("src에 브라우저 기본 확인·알림을 다시 넣지 않는다", () => {
  const files = readdirSync("src", { recursive: true, encoding: "utf8" }).filter(path => /\.[jt]sx?$/.test(path));
  expect(files.length).toBeGreaterThan(0);
  expect(files.filter(path => /\b(?:window|globalThis|self)\s*\.\s*(?:alert|confirm)\b|(?<![\w.$])(?:alert|confirm)\s*\(\s*["'`]/.test(readFileSync(join("src", path), "utf8")))).toEqual([]);
});
