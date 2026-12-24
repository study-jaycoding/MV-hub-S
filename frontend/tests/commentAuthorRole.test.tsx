// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { CommentPanel, type CommentPanelItem } from "../src/components/common/CommentPanel";

let host: HTMLDivElement;
let root: Root;
beforeEach(() => { vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true); host = document.createElement("div"); document.body.append(host); root = createRoot(host); });
afterEach(() => { act(() => root.unmount()); host.remove(); vi.unstubAllGlobals(); });

const item = (id: string, extra: Partial<CommentPanelItem> = {}): CommentPanelItem =>
  ({ id, author: `u-${id}`, author_name: id, text: "글", created_at: "2026-12-22", parent_id: null, ...extra });
const show = (comments: CommentPanelItem[], onSeen?: (c: CommentPanelItem) => void) => act(() => root.render(<CommentPanel
  comments={comments} label="Generation" myId="me" panelRef={() => {}} pos={null} onHeadMouseDown={() => {}} onSeen={onSeen}
  onClose={() => {}} onSend={async () => true} onEdit={async () => true} onDelete={() => {}} />));
const row = (id: string) => host.querySelector<HTMLElement>(`[data-comment-id="${id}"]`)!;

it("이름 앞에 Director·Supervisor·Manager 만 첫 글자로 보이고, 그 밖·옛 서버는 표시가 없다", () => {
  const roles = ["production_director", "supervisor", "product_manager", "admin", "constructor", null, undefined];
  show(roles.map((author_role, i) => item(`c${i}`, { author_role })));
  const tags = roles.map((_, i) => {
    const before = row(`c${i}`).querySelector(".cmt-author")!.previousElementSibling;
    return before && [before.textContent, before.getAttribute("title")];
  });
  expect(tags).toEqual([["D", "Director"], ["S", "Supervisor"], ["M", "Manager"], null, null, null, null]);
});

it("누른 글 하나만 열리고, 단추를 눌러서는 바뀌지 않는다. NEW 는 눌러서 확인된다", () => {
  const onSeen = vi.fn();
  show([item("a"), item("b", { unread: true })], onSeen);
  const open = () => [...host.querySelectorAll<HTMLElement>(".cmt-item.is-open")].map((el) => el.dataset.commentId);
  expect(open()).toEqual([]);
  act(() => row("a").querySelector<HTMLElement>(".cmt-text")!.click());
  expect(open()).toEqual(["a"]);
  act(() => row("b").querySelector<HTMLElement>(".cmt-acts button")!.click());
  expect(open()).toEqual(["a"]);
  expect(onSeen).not.toHaveBeenCalled();
  act(() => row("b").click());
  expect(open()).toEqual(["b"]);
  expect(onSeen).toHaveBeenCalledTimes(1);
});
