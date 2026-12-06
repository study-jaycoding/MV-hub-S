// @vitest-environment jsdom
import { act, type ComponentProps, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { SceneHeadToolbar } from "../src/components/scene/SceneHeadToolbar";
import { SceneToolRail } from "../src/components/scene/SceneToolRail";
import { setLang } from "../src/lib/i18n";
import type { SceneCard } from "../src/lib/scenes";

vi.mock("../src/components/scene/SceneObjectToolbar", () => ({ SceneObjectToolbar: ({ children }: { children: ReactNode }) => <div>{children}</div> }));
let root: Root, host: HTMLDivElement;
const noop = () => {};
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  setLang("ko"); host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); setLang("ko"); vi.unstubAllGlobals(); });
const titles = () => [...host.querySelectorAll("[title], [aria-label]")].map(el => `${el.getAttribute("title") ?? ""} ${el.getAttribute("aria-label") ?? ""}`).join(" ");
const click = (title: string) => act(() => host.querySelector(`[title="${title}"]`)!.dispatchEvent(new MouseEvent("click", { bubbles: true })));
function head(card: SceneCard, tableTarget?: ComponentProps<typeof SceneHeadToolbar>["tableTarget"]) {
  const anchor = { box: { x: 0, y: 0, w: 200, h: 100 }, boardRef: { current: host }, canvasRef: { current: host },
    cameraSource: { subscribe: () => noop, getSnapshot: () => ({ x: 0, y: 0, z: 1 }) } } as ComponentProps<typeof SceneHeadToolbar>;
  act(() => root.render(<SceneHeadToolbar {...anchor} card={card} tableTarget={tableTarget} onStyle={noop} onDelete={noop} />));
}

it("localizes_head_toolbar_and_open_menus_when_language_changes", () => {
  head({ id: "h", kind: "head", x: 0, y: 0, bg: "#ffffff" });
  expect(titles()).toContain("제목 잠그기"); click("글꼴"); expect(host.textContent).toContain("손글씨");
  act(() => setLang("en")); expect(host.textContent).toContain("Handwriting"); expect(titles()).not.toMatch(/[가-힣]/);
  for (const title of ["Background color", "Text color", "Font size", "Text alignment"]) {
    click(title); expect(titles()).not.toMatch(/[가-힣]/); expect(host.textContent).not.toMatch(/[가-힣]/);
  }
  click("Text color");
  expect(host.querySelector('input[type="color"]')?.getAttribute("aria-label")).toBe("Choose custom Text color");
  act(() => setLang("ko")); expect(titles()).toContain("글씨 색 직접 고르기");
  head({ id: "m", kind: "memo", x: 0, y: 0, locked: true }); expect(titles()).toContain("메모 잠금 풀기");
  act(() => setLang("en")); expect(titles()).toContain("Unlock Memo");
});

it("localizes_memo_author_and_table_settings_without_changing_fixed_english_options", () => {
  head({ id: "m", kind: "memo", x: 0, y: 0 }); expect(titles()).toContain("쓴 사람");
  act(() => setLang("en")); expect(titles()).toContain("Author"); expect(titles()).not.toMatch(/[가-힣]/);
  head({ id: "t", kind: "table", x: 0, y: 0 }, { style: {}, opts: { inside: true, outline: true, innerFill: true, outerFill: false },
    deleteLabel: "Delete table", deleteDisabled: false, onOption: noop });
  click("Table settings"); expect(host.textContent).toContain("Table options"); expect(host.textContent).toContain("Delete table");
  expect(titles()).toContain("Lock Table"); expect(titles()).not.toMatch(/[가-힣]/);
  act(() => setLang("ko")); expect(titles()).toContain("표 설정"); expect(titles()).toContain("표 잠그기");
  expect(host.textContent).toContain("Inside borders");
});

it("localizes_tool_rail_and_open_drawing_palette_without_remount", () => {
  const draw = (tool: "draw" | "memo") => act(() => root.render(<SceneToolRail tool={tool} onTool={noop} onUndo={noop} onRedo={noop}
    memoColor="#ffffff" onMemoColor={noop} onAdd={noop} drawSettings={{ tool: "pen", width: 2, color: "#ffffff" }} onDrawSettings={noop} />));
  draw("draw"); draw("draw"); expect(titles()).toContain("그리기 도구");
  act(() => setLang("en")); expect(titles()).toContain("Drawing tools"); expect(titles()).not.toMatch(/[가-힣]/);
  expect(host.querySelector('input[type="color"]')?.getAttribute("aria-label")).toBe("Choose custom Stroke color");
  draw("memo"); expect(titles()).toContain("Next memo color"); expect(titles()).not.toMatch(/[가-힣]/);
  act(() => setLang("ko")); expect(titles()).toContain("다음 메모 색"); expect(titles()).toContain("캔버스 도구");
});
