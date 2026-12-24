// @vitest-environment jsdom
import * as dialogs from "../src/lib/askConfirm";
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { api } from "../src/api";
import { GenCommentPanel } from "../src/components/GenCommentPanel";
import { useCommentBadgePoll } from "../src/lib/useCommentBadgePoll";
import type { Generation } from "../src/types";

let host: HTMLDivElement, root: Root;
const reply = (text: string) => ({ ok: true, json: async () => [
  { id: "c", text, author: "me", author_name: "me", created_at: "2026-12-17", parent_id: null },
] });
const show = (genId: string, syncTick = 0) => act(async () => {
  root.render(<GenCommentPanel genId={genId} label={genId} myId="me" syncTick={syncTick}
    onClose={() => {}} onChanged={() => {}} />);
});

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  host = document.createElement("div");
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function PolledPanel({ open }: { open: boolean }) {
  const [generations, setGens] = useState([{ id: "g", shared: true, comment_count: 1, has_unread: false } as Generation]);
  const [tick, setTick] = useState(0);
  useCommentBadgePoll({ generations, setGens, teamReady: true, openCommentGenId: open ? "g" : null,
    onRefreshPanel: () => setTick(t => t + 1) });
  return open ? <GenCommentPanel genId="g" label="g" myId="me" syncTick={tick}
    onClose={() => {}} onChanged={() => {}} /> : null;
}

it("reads once on open and reopen with unchanged counts, but refreshes edits at 10s", async () => {
  vi.useFakeTimers();
  const fetch = vi.fn().mockResolvedValueOnce(reply("initial")).mockResolvedValue(reply("edited"));
  vi.stubGlobal("fetch", fetch);
  const counts = vi.spyOn(api, "commentCounts").mockResolvedValue({ g: { comment_count: 1, has_unread: false } });
  const render = (open: boolean) => act(async () => root.render(<PolledPanel open={open} />));
  const pass = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
  await render(false);
  await pass(11000);
  await render(true);
  await pass(0);
  expect(counts).toHaveBeenCalledTimes(1);
  expect(fetch).toHaveBeenCalledTimes(1);
  await pass(10000);
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(host.textContent).toContain("edited");
  await render(false);
  await pass(11000);
  await render(true);
  await pass(0);
  expect(counts).toHaveBeenCalledTimes(3);
  expect(fetch).toHaveBeenCalledTimes(3);
});

it("opens once with an existing sync tick, then reloads on a new tick", async () => {
  let finish!: (response: ReturnType<typeof reply>) => void;
  const fetch = vi.fn().mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }))
    .mockResolvedValueOnce(reply("synced")).mockResolvedValue(reply("second"));
  vi.stubGlobal("fetch", fetch);
  api.prefetchGenComments("first");
  await show("first", 5);
  expect(fetch).toHaveBeenCalledTimes(1);
  await show("first", 6);
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(host.textContent).toContain("synced");
  await show("second", 7);
  expect(fetch).toHaveBeenCalledTimes(3);
  await act(async () => finish(reply("late")));
  expect(host.textContent).toContain("second");
  expect(host.textContent).not.toContain("late");
  expect(api.genCommentsCached("first")?.[0].text).toBe("synced");
});

it("does not paint a late shared hover under another card", async () => {
  let finish!: (response: ReturnType<typeof reply>) => void;
  const fetch = vi.fn().mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }))
    .mockResolvedValue(reply("current"));
  vi.stubGlobal("fetch", fetch);
  api.prefetchGenComments("before");
  await show("before");
  await show("after");
  await act(async () => finish(reply("prior")));
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(api.genCommentsCached("before")?.[0].text).toBe("prior");
  expect(host.textContent).toContain("current");
  expect(host.textContent).not.toContain("prior");
});

it("reads again after save and delete even with an earlier read pending", async () => {
  let finish!: (response: ReturnType<typeof reply>) => void;
  const fetch = vi.fn().mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }))
    .mockResolvedValueOnce(reply("saved")).mockResolvedValue({ ok: true, json: async () => [] });
  vi.stubGlobal("fetch", fetch);
  vi.spyOn(api, "addGenComment").mockResolvedValue({ id: "c" });
  vi.spyOn(api, "deleteGenComment").mockResolvedValue({ ok: true });
  vi.spyOn(dialogs, "askConfirm").mockResolvedValue(true);
  await show("save");
  const input = host.querySelector<HTMLInputElement>('input[name="c"]')!;
  await act(async () => {
    input.value = "saved";
    input.form!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  });
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(host.textContent).toContain("saved");
  const remove = [...host.querySelectorAll<HTMLButtonElement>(".cmt-acts button")].find(b => b.textContent === "삭제")!;
  await act(async () => remove.click());
  expect(fetch).toHaveBeenCalledTimes(3);
  await act(async () => finish(reply("late")));
  expect(host.querySelector(".cmt-item")).toBeNull();
  expect(api.genCommentsCached("save")).toEqual([]);
});

it("묻는 동안 동기화가 와 목록이 새로 서도 '삭제'는 그대로 듣는다", async () => {
  vi.stubGlobal("fetch", vi.fn().mockImplementation(async () => reply("saved")));
  const remove = vi.spyOn(api, "deleteGenComment").mockResolvedValue({ ok: true });
  let answer!: (accepted: boolean) => void;
  vi.spyOn(dialogs, "askConfirm").mockImplementation(() => new Promise(resolve => { answer = resolve; }));
  await show("sync");
  await act(async () => [...host.querySelectorAll<HTMLButtonElement>(".cmt-acts button")].find(b => b.textContent === "삭제")!.click());
  await show("sync", 1);
  await act(async () => answer(true));
  expect(remove).toHaveBeenCalledExactlyOnceWith("c");
});
