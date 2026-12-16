// @vitest-environment jsdom
// 캔버스 탭 안의 보는 것(목록·캔버스·페이지)도 뒤로가기 기록에 싣는다(Jay 2026-12-02) — 쌓기/고쳐 적기·되살리기·다른 기록에 이어 싣기.
import { act, useRef, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useAppNavigation, type NavCanvas } from "../src/lib/useAppNavigation";
import { bringCanvasForward, canvasWindowLive, findFloatingCanvas } from "../src/lib/popupWindows";
import type { Filters, InfoTarget, PreviewTarget } from "../src/types";

let host: HTMLDivElement;
let root: Root;
let nav: ReturnType<typeof useAppNavigation>;
let tab: Filters["tab"];
let restored: NavCanvas[];

function Harness() {
  const [filters, setFilters] = useState<Filters>({ tab: "compose" });
  const [, setEditOpen] = useState(false);
  const [, setAdminOpen] = useState(false);
  const [, setPreview] = useState<PreviewTarget | null>(null);
  const [, setCommentGenId] = useState<string | null>(null);
  const [, setInfo] = useState<InfoTarget | null>(null);
  const [, setBoardFocusId] = useState<string | null>(null);
  const [, setBoardArrange] = useState(0);
  const lastBoardFocusRef = useRef<string | null>(null);
  nav = useAppNavigation({
    currentTab: filters.tab, lastBoardFocusRef, setPreview, setCommentGenId, setAdminOpen, setInfo,
    setBoardFocusId, setBoardArrange, setFilters, setEditOpen, restoreCanvas: canvas => { restored.push(canvas); },
  });
  tab = filters.tab;
  return null;
}
const pop = (state: unknown) => act(() => { window.dispatchEvent(new PopStateEvent("popstate", { state })); });
const entry = (over: Record<string, unknown>) => ({ chv: { tab: "compose", focusId: null, ov: null, key: 0, ...over } });

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  window.history.replaceState(null, "");
  restored = [];
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => root.render(<Harness />));
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.restoreAllMocks();
});

it("다른 창의 열림 신호만 있으면 이 탭에서 앞으로 가져올 수 없다", async () => {
  Object.defineProperty(navigator, "locks", { configurable: true, value: {
    query: async () => ({ held: [{ name: "mvhub-canvas-window" }] }),
    request: () => new Promise(() => {}),
  } });
  try {
    await findFloatingCanvas();
    expect(canvasWindowLive()).toBe(true);
    expect(bringCanvasForward()).toBe(false);
  } finally { Reflect.deleteProperty(navigator, "locks"); }
});

it("사람이 고른 이동만 한 칸 쌓고 그 밖은 지금 기록을 고쳐 적으며, 캔버스 보기가 아직 없는 기록 위로는 쌓지 않는다", () => {
  const push = vi.spyOn(window.history, "pushState"), replace = vi.spyOn(window.history, "replaceState");
  act(() => nav.syncCanvas({ list: true, scene: "A" }, true)); // 지금 기록엔 캔버스 보기가 없다 → 고쳐 적기
  expect(push).not.toHaveBeenCalled(); expect(window.history.state.chv.cv).toEqual({ list: true, scene: "A" });
  act(() => nav.syncCanvas({ list: false, scene: "P" }, true)); // 목록에서 페이지 열기 = 한 칸
  expect(push).toHaveBeenCalledTimes(1); expect(window.history.state.chv.cv).toEqual({ list: false, scene: "P" });
  act(() => nav.syncCanvas({ list: false, scene: "P" }, true)); // 같은 보기면 아무 일도 없다
  expect(push).toHaveBeenCalledTimes(1);
  const replaced = replace.mock.calls.length;
  act(() => nav.syncCanvas({ list: false, scene: "Q" }, false)); // 지워져 바뀜 등 = 고쳐 적기
  expect(push).toHaveBeenCalledTimes(1); expect(replace.mock.calls.length).toBe(replaced + 1); expect(window.history.state.chv.cv).toEqual({ list: false, scene: "Q" });
  act(() => nav.syncCanvas({ list: true, scene: "Q" }, true)); expect(push).toHaveBeenCalledTimes(2);
  act(() => nav.syncCanvas({ list: true, scene: "R" }, true)); // 목록끼리는 뒤의 캔버스가 달라도 같은 보기
  expect(push).toHaveBeenCalledTimes(2); expect(replace.mock.calls.length).toBe(replaced + 1);
});

it("목록끼리도 들어간 폴더가 다르면 한 칸 쌓고(폴더 카드 → 폴더 안), 그 기록으로 돌아오면 폴더를 되살린다(Jay 12-02)", () => {
  const push = vi.spyOn(window.history, "pushState");
  act(() => nav.syncCanvas({ list: true, scene: "A" }, false));
  act(() => nav.syncCanvas({ list: true, scene: "A", folder: "f" }, true)); // 폴더 카드로 들어감 = 한 칸
  expect(push).toHaveBeenCalledTimes(1); expect(window.history.state.chv.cv).toEqual({ list: true, scene: "A", folder: "f" });
  act(() => nav.syncCanvas({ list: true, scene: "B", folder: "f" }, true)); // 같은 폴더면 뒤의 캔버스가 달라도 같은 보기
  expect(push).toHaveBeenCalledTimes(1);
  act(() => nav.syncCanvas({ list: true, scene: "A" }, true)); // 폴더에서 나옴 = 한 칸
  expect(push).toHaveBeenCalledTimes(2);
  pop(entry({ cv: { list: true, scene: "A", folder: "f" } }));
  expect(restored).toEqual([{ list: true, scene: "A", folder: "f" }]);
});

it("뒤로·앞으로 가기로 캔버스 탭 기록에 오면 그 보기를 되살리고, 다른 탭·캔버스 보기 없는 옛 기록은 건드리지 않는다", () => {
  act(() => nav.syncCanvas({ list: false, scene: "P" }, false));
  pop(entry({ cv: { list: true, scene: "A" } }));
  expect(restored).toEqual([{ list: true, scene: "A" }]);
  const push = vi.spyOn(window.history, "pushState");
  act(() => nav.syncCanvas({ list: true, scene: "A" }, true)); // 되살린 뒤의 동기화는 같은 보기라 쌓지 않는다
  expect(push).not.toHaveBeenCalled();
  pop(entry({ tab: "my", cv: { list: false, scene: "B" } })); expect(tab).toBe("my");
  pop(entry({})); expect(tab).toBe("compose");
  expect(restored).toHaveLength(1);
});

it("겹·편집·탭 기록이 캔버스 보기를 이어 싣는다 — 크게 보기를 닫거나 다른 탭에서 돌아와도 보던 캔버스", () => {
  act(() => nav.syncCanvas({ list: false, scene: "A" }, false));
  act(() => nav.openPreview({ url: "x.png" } as PreviewTarget)); expect(window.history.state.chv.cv).toEqual({ list: false, scene: "A" });
  act(() => nav.openEdit()); expect(window.history.state.chv.cv).toEqual({ list: false, scene: "A" });
  act(() => nav.navTab("my")); expect(window.history.state.chv.cv).toEqual({ list: false, scene: "A" });
  act(() => nav.enterBoard("g1")); expect(window.history.state.chv.cv).toEqual({ list: false, scene: "A" });
  expect(restored).toEqual([]); // 앞으로 여는 navigate 는 되살리지 않는다(지금 보기의 사본)
});
