// @vitest-environment jsdom
// 캔버스 '생성 결과' 창의 카드 우클릭 = 앱 메뉴(Jay 12-14) — 브라우저 메뉴(새 탭에서 이미지 열기 등)를 막고, 폴더 창과 같은 메뉴를 연다.
// 생성 카드면 연 노드(씬·카드)를 실어 크게 보기·정보에서 고친 결과가 그 노드에 붙고, 고른 묶음 안의 카드면 그 묶음을 다빈치로 보낸다.
import { act, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { SceneVariantPopup } from "../src/components/scene/SceneVariantPopup";
import type { SceneCard } from "../src/lib/scenes";
import type { Generation } from "../src/types";

vi.mock("virtua", async () => {
  const { forwardRef } = await import("react");
  return { Virtualizer: forwardRef((props: { data: unknown[]; children: (row: unknown) => React.ReactNode }, _ref) => <>{props.data.map(props.children)}</>) };
});
vi.mock("../src/api", () => ({ api: { thumbOrRaw: (path: string) => path, mediaUrl: (path: string) => path, prefetchGenComments: () => {} } }));
vi.mock("../src/lib/useGenerationViewsSynced", () => ({ useGenerationViewsSynced: () => ({ card: {}, asset: {} }) }));
vi.mock("../src/lib/useOutsideDragSelect", () => ({ useOutsideDragSelect: () => {} }));
vi.mock("../src/lib/modelCatalog", () => ({ useModelDisplayName: () => (name: string) => name }));

const noop = () => {};
const generation = (id: string): Generation => ({
  id, worker_id: "worker", worker_name: null, prompt: id, display_prompt: null, model: null, params: {}, color: null,
  status: "done", error: null, created_at: "2026-10-07 00:00:00", tags: [], auto_tags: [], references: [],
  assets: [{ id: `asset-${id}`, generation_id: id, type: "image", file_path: `/${id}.png`, thumbnail_path: null, source_url: null, cached: true }],
  shared: false, parent_gen_id: null, is_source: false, source_name: null, comment: null, comment_count: 0, has_unread: false,
  local_only: false, creator_uid: null, creator_name: null, is_mine: true, workspace_scope: "personal", workspace_id: null,
  workspace_name: null, project_id: null, deleted: false,
} as Generation);
const gens = ["a", "b", "c"].map(generation);
const onItemMenu = vi.fn();
let root: Root;
let host: HTMLDivElement;

function props(selected: string[], kind: SceneCard["kind"] = "generation"): ComponentProps<typeof SceneVariantPopup> {
  return {
    card: { id: "card", kind, genId: "a", genIds: ["a", "b", "c"], x: 0, y: 0 }, total: 3, sceneId: "scene",
    generations: gens, dimIds: new Set(), disabledIds: new Set(), projects: [], autoTagOptions: [],
    view: { scale: 1, layout: "grid", groupByDate: false, fill: true },
    ui: {
      selectedIds: new Set(selected), setSelected: noop, resolveHighlightedIds: new Set(), scrollRequest: null,
      gripDragging: false, setGripDragging: noop,
    },
    gen: { onBulkTags: noop, onPublish: noop, onUnpublish: noop, onFinalize: noop, onUnfinalize: noop, onItemMenu },
    actions: { setCardMenu: noop, setCardVariant: noop, pruneVariants: noop, latestCard: () => undefined },
  };
}
const render = (selected: string[], kind?: SceneCard["kind"]) => act(() => root.render(<SceneVariantPopup {...props(selected, kind)} />));
const card = (id: string) => host.querySelector<HTMLElement>(`.scene-varwin .gen-cell[data-id="${id}"] .card`)!;
function rightClick(element: Element): MouseEvent {
  const event = new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2, clientX: 40, clientY: 60 });
  act(() => { element.dispatchEvent(event); });
  return event;
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} unobserve() {} });
  onItemMenu.mockClear();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

it("카드 우클릭은 브라우저 메뉴를 막고 앱 메뉴를 연 노드와 함께 연다 — 고른 묶음 안이면 그 묶음, 밖이면 그 카드만", () => {
  render(["a", "c"]);
  expect(rightClick(card("c")).defaultPrevented).toBe(true);
  expect(onItemMenu).toHaveBeenLastCalledWith(gens[2], 40, 60, "scene", "card", [gens[0], gens[2]]);
  rightClick(card("b"));
  expect(onItemMenu).toHaveBeenLastCalledWith(gens[1], 40, 60, "scene", "card", [gens[1]]);
});

it("copy_B_popup_regenerate", () => {
  const input = props(["b"]), onRegenerate = vi.fn();
  act(() => root.render(<SceneVariantPopup {...input} gen={{ ...input.gen, onRegenerate }} />));
  act(() => card("b").querySelector<HTMLButtonElement>('button[title="재생성"]')!.click());
  expect(onRegenerate).toHaveBeenCalledWith(gens[1], { sceneId: "scene", cardId: "card" });
});

it("결과를 쌓지 않는 카드의 창은 노드 문맥 없이 연다", () => {
  render([], "reference");
  expect(rightClick(card("a")).defaultPrevented).toBe(true);
  expect(onItemMenu).toHaveBeenLastCalledWith(gens[0], 40, 60, undefined, undefined, [gens[0]]);
});
