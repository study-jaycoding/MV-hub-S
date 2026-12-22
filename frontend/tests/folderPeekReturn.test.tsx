// @vitest-environment jsdom
// 폴더 창을 닫은 뒤 보던 자리로 돌아가기(Jay 2026-12-22) — 격자가 누른 카드의 줄을 열기 전과 같은 높이에 놓고, 손댄 뒤에는 끌고 가지 않는다.
import { act, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ThumbnailGrid } from "../src/components/ThumbnailGrid";
import type { Generation } from "../src/types";

const scrolls = vi.hoisted(() => [] as unknown[][]);
vi.mock("virtua", async () => {
  const { forwardRef, useImperativeHandle } = await import("react");
  return { Virtualizer: forwardRef((props: { data: unknown[]; children: (row: unknown) => React.ReactNode }, ref) => {
    useImperativeHandle(ref, () => ({ scrollToIndex: (...args: unknown[]) => scrolls.push(args) }));
    return <>{props.data.map(props.children)}</>;
  }) };
});
vi.mock("../src/api", () => ({ api: { thumbOrRaw: (path: string) => path, mediaUrl: (path: string) => path } }));
vi.mock("../src/lib/useGenerationViewsSynced", () => ({ useGenerationViewsSynced: () => ({ card: {}, asset: {} }) }));
vi.mock("../src/lib/modelCatalog", () => ({ useModelDisplayName: () => (name: string) => name }));
vi.mock("../src/lib/i18n", () => ({ t: (value: string) => value, useT: () => (value: string) => value }));
vi.mock("../src/lib/teamSeen", () => ({
  subscribeTeamSeen: () => () => {}, getTeamSeenVersion: () => 0,
  isFreshGen: () => false, ackTeamFresh: vi.fn(), getTeamBase: () => null,
  ackAllLabel: () => "", isAckedFor: () => false, ackTeamFreshKeys: vi.fn(),
}));
vi.mock("../src/components/MediaThumbnail", () => ({ MediaThumbnail: () => <span>thumbnail</span> }));

type GridProps = ComponentProps<typeof ThumbnailGrid>;
const generation = (id: string): Generation => ({
  id, model: "test", prompt: "test", status: "done", created_at: "2026-10-01T12:00:00Z",
  assets: [{ id: `asset-${id}`, type: "image", file_path: `/test/${id}.png` }],
  tags: [], auto_tags: [], references: [], shared: false, is_mine: true, params: {},
}) as unknown as Generation;
const generations = Array.from({ length: 40 }, (_, i) => generation(`g${i}`));
const noop = () => {};
let host: HTMLDivElement;
let root: Root;
let frames: FrameRequestCallback[];
const touched = vi.fn();
function draw(resolveScrollRequest: GridProps["resolveScrollRequest"], list = generations) {
  act(() => root.render(<ThumbnailGrid
    generations={list} tab="my" scale={1} fill layout="grid" groupByDate={false} selectedIds={new Set()}
    onSelectedChange={noop} onToggleSelect={noop} onSetSource={noop} onSetTags={noop} onOpenComments={noop} onRegenerate={noop}
    onPublish={noop} onUnpublish={noop} onFinalize={noop} onUnfinalize={noop} onImport={noop} onRestore={noop} dimDeleted={false}
    onInfo={noop} onPreview={noop} resolveScrollRequest={resolveScrollRequest} onScrollTouched={touched} />));
  act(() => { for (const frame of frames.splice(0)) frame(0); });
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  scrolls.length = 0;
  touched.mockClear();
  frames = [];
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => frames.push(callback));
  vi.stubGlobal("cancelAnimationFrame", noop);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); vi.unstubAllGlobals(); });

it("puts the row back at the height it had, and once more when the fresh list is applied", () => {
  draw({ generationId: "g30", nonce: 0, rowTop: 120.5, settle: 0 });
  const row = scrolls.at(-1)![0] as number;
  expect(row).toBeGreaterThan(0);
  expect(scrolls.at(-1)![1]).toEqual({ align: "start", offset: -120.5 });
  const before = scrolls.length;
  draw({ generationId: "g30", nonce: 0, rowTop: 120.5, settle: 1 }, [...Array.from({ length: 20 }, (_, i) => generation(`new${i}`)), ...generations]);
  expect(scrolls.length).toBe(before + 1);
  expect(scrolls.at(-1)![0]).toBeGreaterThan(row); // 위에 새 카드가 생겨도 보던 카드를 따라간다
});

it("leaves the user alone after they scroll, and tells the owner to drop the request", () => {
  draw({ generationId: "g30", nonce: 0, rowTop: 120, settle: 0 });
  const before = scrolls.length;
  act(() => { host.querySelector(".gen-grid")!.dispatchEvent(new WheelEvent("wheel", { bubbles: true })); });
  expect(touched).toHaveBeenCalledTimes(1);
  draw({ generationId: "g30", nonce: 0, rowTop: 120, settle: 1 });
  expect(scrolls.length).toBe(before);
});

it("only brings the card into view when its height is unknown", () => {
  draw({ generationId: "g30", nonce: 0 });
  expect(scrolls.at(-1)![1]).toEqual({ align: "nearest" });
});
