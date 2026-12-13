// @vitest-environment jsdom
// U20: U12 기록 결정 ③·④의 지연 수신과 상위 소유권 경계를 고정한다.
import { act, useSyncExternalStore, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SceneBoard } from "../src/components/scene/SceneBoard";
import { GraphNotesLayer } from "../src/components/assets/graph/GraphNotesLayer";
import { GraphNotesSession } from "../src/components/assets/graph/assetGraphNotes";
import { graphNotesApi, type GraphNotesData, type GraphNotesRead } from "../src/api";
import { getAccountNamespace } from "../src/lib/accountScope";
import { holdUnload } from "../src/lib/unloadGuard";
import { normalizeTableCard } from "../src/lib/sceneTable";
import { writeSceneSnapshot, type Scene, type SceneCard } from "../src/lib/scenes";
import { mergeExternalSceneList, mergePatchedSceneList } from "../src/lib/useSceneCoordination";
import * as sceneWindows from "../src/lib/popupWindows";

vi.mock("../src/lib/useSceneGenData", () => ({ useSceneGenData: () => ({
  genData: {}, genDataRef: { current: {} }, setGenData: () => {},
  missingIds: new Set(), disabledIds: new Set(), refParents: {},
}) }));

const mounts: Array<{ host: HTMLDivElement; root: Root }> = [];
const noop = () => {};
const makeTable = () => normalizeTableCard({ id: "table", kind: "table", x: 10, y: 20 });
const makeScene = (card: SceneCard): Scene => ({
  id: "u20", name: "U20", created_at: 0, cards: [card], edges: [], groups: [], camera: { x: 0, y: 0, z: 1 },
});
const mount = () => {
  const host = document.createElement("div"); document.body.append(host);
  const value = { host, root: createRoot(host) }; mounts.push(value); return value;
};
const query = (host: HTMLElement, selector: string) => {
  const found = host.querySelector<HTMLElement>(selector); expect(found, selector).not.toBeNull(); return found!;
};
const mouse = (target: HTMLElement, type: string) => act(async () => {
  target.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, button: 0 }));
});
const inputValue = (input: HTMLElement) => input instanceof HTMLInputElement || input instanceof HTMLTextAreaElement ? input.value : input.textContent;
const type = (input: HTMLElement, value: string) => act(async () => {
  if (input instanceof HTMLInputElement || input instanceof HTMLTextAreaElement) {
    const prototype = input instanceof HTMLInputElement ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype;
    Object.getOwnPropertyDescriptor(prototype, "value")!.set!.call(input, value);
  } else input.textContent = value;
  input.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText" }));
});
const tick = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const deferred = <T,>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; }); return { promise, resolve };
};

beforeEach(() => {
  vi.useFakeTimers(); vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("BroadcastChannel", undefined);
  vi.stubGlobal("fetch", vi.fn(() => Promise.reject(new Error("U20: network forbidden"))));
  vi.stubGlobal("requestAnimationFrame", () => 1); vi.stubGlobal("cancelAnimationFrame", noop);
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({
    x: 0, y: 0, left: 0, top: 0, width: 1000, height: 700, right: 1000, bottom: 700, toJSON() {},
  });
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(108);
  localStorage.clear(); sessionStorage.clear();
});
afterEach(async () => {
  for (const { root, host } of mounts.splice(0)) { await act(async () => root.unmount()); host.remove(); }
  holdUnload("캔버스:u20-notes", false);
  vi.clearAllTimers(); vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals();
});

function board(first: Scene) {
  const { host, root } = mount();
  const actions: NonNullable<ComponentProps<typeof SceneBoard>["actionRef"]> = { current: null };
  const screen: NonNullable<ComponentProps<typeof SceneBoard>["screenRef"]> = { current: null };
  const saves: Scene[] = [];
  const onChange: ComponentProps<typeof SceneBoard>["onChange"] = snapshot => {
    return writeSceneSnapshot({ accountNamespace: getAccountNamespace(), sceneId: first.id }, snapshot, (_id, copied) => {
      saves.push({ ...first, ...copied }); return true;
    });
  };
  return { host, actions, screen, saves, render: (scene = first) => act(async () => {
    root.render(<SceneBoard scene={scene} onChange={onChange} actionRef={actions} screenRef={screen} />);
  }) };
}

async function twoBoards() {
  const first = makeScene(makeTable()), a = board(first), b = board(structuredClone(first));
  await a.render(); await b.render();
  await mouse(query(a.host, ".scene-card-table"), "click");
  await mouse(query(a.host, ".scene-table-cell"), "dblclick");
  const input = query(a.host, ".scene-table-edit");
  await type(input, "가"); await tick(400);
  expect(a.saves).toHaveLength(1);
  const oldOwnSave = a.saves[0];
  await type(input, "가나");
  expect(a.screen.current!.snapshot().cards[0].table!.cells[0][0]).toBe("가나");
  await a.render(oldOwnSave);
  expect(a.screen.current!.snapshot().cards[0].table!.cells[0][0]).toBe("가나");
  expect(inputValue(input)).toBe("가나");

  // 두 번째 창의 수신은 직렬화 경계를 흉내 낸다. 실제 두 브라우저/저장소 운송 시험은 아니다.
  // B는 공개 편집 명령을 써 A의 초점을 빼앗지 않고 같은 표의 다른 칸을 편집한다.
  await b.render(structuredClone(oldOwnSave));
  await act(async () => {
    expect(b.actions.current!.commitDocument({ type: "editTable", cardId: "table",
      action: { type: "text", row: 0, col: 1, text: "다른 창" } })).toBe(true);
    b.actions.current!.flushPending();
  });
  const foreign = structuredClone(b.saves.at(-1)!);
  expect(foreign.cards[0].table!.cells[0].slice(0, 2)).toEqual(["가", "다른 창"]);
  // 소유 창은 외부 본문을 직접 받지 않는다. 첫 재현의 강제 주입은 이 관문을 우회했다.
  const notify = vi.fn();
  await a.render(mergeExternalSceneList([oldOwnSave], [foreign], first.id, false, notify)[0]);
  expect(notify).toHaveBeenCalledTimes(1);
  const afterReceive = inputValue(input);
  await type(input, `${afterReceive}다`);
  await act(async () => { input.blur(); });
  const savedRow = a.saves.at(-1)!.cards[0].table!.cells[0];
  expect(savedRow[1]).toBe(""); // 기존 정책: 외부 변경은 안내만 하고 이 창의 본문은 보존한다.
  return { afterReceive, savedText: savedRow[0] };
}

describe("U20 가: 두 판의 같은 표, 자기 옛 저장본 다음 다른 창 변경", () => {
  it("수신 상류: 활성 창은 외부 본문을 보존하지만 following과 같은 씬 저장 반영은 교체", () => {
    const first = makeScene(makeTable()), external = structuredClone(first);
    external.cards[0].table!.cells[0][1] = "다른 창";
    const notify = vi.fn();
    expect(mergeExternalSceneList([first], [external], first.id, false, notify)[0].cards).toBe(first.cards);
    expect(notify).toHaveBeenCalledTimes(1);
    expect(mergeExternalSceneList([first], [external], first.id, true, noop)[0]).toBe(external);
    expect(mergePatchedSceneList([first], [external], first.id, first.id)[0]).toBe(external);
  });
  it("following 수신은 본문을 반영하지만 소유권 없는 창의 편집은 거절한다", async () => {
    const first = makeScene(makeTable()), a = board(first);
    await a.render();
    const foreign = structuredClone(first); foreign.cards[0].table!.cells[0][0] = "다른 창";
    vi.spyOn(sceneWindows, "ownsScene").mockReturnValue(false);
    await a.render(mergeExternalSceneList([first], [foreign], first.id, true, noop)[0]);
    await act(async () => {
      expect(a.actions.current!.commitDocument({ type: "editTable", cardId: "table",
        action: { type: "text", row: 0, col: 0, text: "내 입력" } })).toBe(false);
      a.actions.current!.flushPending();
    });
    expect(a.screen.current!.snapshot().cards[0].table!.cells[0][0]).toBe("다른 창");
    expect(a.saves).toHaveLength(0);
  });
  it("소유 창은 늦은 자기 저장본·외부 변경 안내에도 가나를 유지하고 가나다 저장", async () => {
    expect(await twoBoards()).toEqual({ afterReceive: "가나", savedText: "가나다" });
  });
});

function notesLayer() {
  const { host, root } = mount();
  const session = new GraphNotesSession("u20-notes", getAccountNamespace(), { workspace_id: "w", project: "P", dir: "u20", view: "files" });
  const props = { session, disabled: false, reset: 0, tool: "select" as const,
    drawSettings: { tool: "pen" as const, width: 2 as const, color: "#ffffff" }, memoColor: "#ffffff",
    onTool: noop, onSelect: noop, onBounds: noop, onBreakChain: noop, isGraphKey: () => true,
    toWorld: (x: number, y: number) => ({ x, y }), zoom: () => 1, board: { current: host },
    camera: { subscribe: () => noop, getSnapshot: () => ({ x: 0, y: 0, z: 1 }) }, grouped: () => false };
  function Connected() {
    const state = useSyncExternalStore(session.subscribe, session.snapshot);
    return <GraphNotesLayer {...props} data={state.data} reset={state.reset} onChange={data => session.edit(data)} />;
  }
  return { host, root, session, props, Connected };
}
const openNoteCell = async (host: HTMLElement) => {
  await mouse(query(host, ".scene-table-cell"), "dblclick");
  return query(host, ".scene-table-edit");
};

it("U20 나 실제 경로: 늦은 PUT 응답·GET 본문 모두 가나다 초안을 덮지 않는다", async () => {
  const { host, root, session, Connected } = notesLayer();
  const initial: GraphNotesRead = { data: { v: 1, items: [makeTable()] }, revision: 0, restore_generation: "g1" };
  const get = vi.spyOn(graphNotesApi, "get").mockResolvedValue(initial);
  const firstPut = deferred<{ revision: number }>(), secondPut = deferred<{ revision: number }>();
  const put = vi.spyOn(graphNotesApi, "put").mockReturnValueOnce(firstPut.promise).mockReturnValueOnce(secondPut.promise);
  await session.load(); await act(async () => root.render(<Connected />));
  // 편집 전 시작한 조회를 잡아 두고, 실제 API 반환 객체처럼 출처 없는 본문을 늦게 준다.
  const lateGet = deferred<GraphNotesRead>(); get.mockReturnValueOnce(lateGet.promise);
  const loading = session.load();
  const input = await openNoteCell(host);
  await type(input, "가"); await tick(500);
  expect(put).toHaveBeenCalledTimes(1);
  const sent = structuredClone(put.mock.calls[0][0].data);
  await type(input, "가나"); await type(input, "가나다");
  expect(inputValue(input)).toBe("가나다");
  await act(async () => { lateGet.resolve({ ...initial, data: sent, revision: 1 }); await loading; });
  expect(inputValue(input)).toBe("가나다");
  await act(async () => { firstPut.resolve({ revision: 1 }); });
  expect(inputValue(input)).toBe("가나다");
  expect(put).toHaveBeenCalledTimes(2);
  expect(put.mock.calls[1][0].base_revision).toBe(1);
  expect(put.mock.calls[1][0].data.items[0].table!.cells[0][0]).toBe("가나다");
  await act(async () => { secondPut.resolve({ revision: 2 }); });
  expect(session.snapshot()).toMatchObject({ dirty: false, saving: false });
  expect(session.snapshot().data.items[0].table!.cells[0][0]).toBe("가나다");
  expect(inputValue(input)).toBe("가나다");
});

async function forcedNotesEcho() {
  const { host, root, props } = notesLayer();
  let current: GraphNotesData = { v: 1, items: [makeTable()] };
  const render = () => act(async () => root.render(<GraphNotesLayer {...props} data={current} onChange={data => { current = data; }} />));
  await render(); const input = await openNoteCell(host);
  await type(input, "가"); await render();
  const old = structuredClone(current);
  await type(input, "가나"); await render();
  await type(input, "가나다"); await render();
  expect(inputValue(input)).toBe("가나다");
  // 세션을 우회해 본문을 강제로 주입한 조건부 재현. 현행 GraphNotesSession의 실제 PUT 경로가 아니다.
  current = old; await render();
  return inputValue(input);
}
describe("U20 나 조건부: 출처 없는 옛 본문을 GraphNotesLayer에 직접 주입", () => {
  it("기록: 실제 세션이 전달하지 않는 옛 본문을 강제 주입하면 가로 덮인다", async () => {
    // 실제 PUT은 본문을 반환하지 않고 GET은 편집 중 수신을 거른다. 카드 동작 변경 대상이 아니다.
    expect(await forcedNotesEcho()).toBe("가");
  });
});

const otherCards = [
  { kind: "text", open: ".scene-textview-inline", input: ".scene-textedit" },
  { kind: "memo", open: ".scene-memonode", input: ".scene-memonode-edit" },
  { kind: "head", open: ".scene-headnode-text", input: ".scene-headnode-edit" },
  { kind: "output", open: null, input: ".scene-portedit-name" },
  { kind: "set", open: ".scene-setnode-tagview", input: ".scene-setnode-pill.edit" },
] as const;
async function otherCardEcho(test: typeof otherCards[number], newerSaved = false) {
  const a = board(makeScene({ id: "other", kind: test.kind, x: 10, y: 20, text: "", setCfg: test.kind === "set" ? { tagsText: "" } : undefined }));
  await a.render(); await act(async () => { a.screen.current!.selectCards(["other"]); });
  if (test.open) await mouse(query(a.host, test.open), test.kind === "set" ? "click" : "dblclick");
  const input = query(a.host, test.input);
  await type(input, "가"); await tick(400);
  expect(a.saves).toHaveLength(1);
  const echo = a.saves[0];
  await type(input, "가나"); expect(inputValue(input)).toBe("가나");
  if (newerSaved) { await tick(400); await a.render(a.saves.at(-1)!); }
  await a.render(echo);
  const afterReceive = inputValue(input);
  await type(input, `${afterReceive}다`); await tick(400);
  const saved = a.saves.at(-1)!.cards[0];
  return { afterReceive, savedText: test.kind === "set" ? saved.setCfg!.tagsText : saved.text };
}
describe.each(otherCards)("U20 others: $kind", test => {
  it("더 최신 저장본 뒤 옛 자기 저장본이 와도 가나 유지·가나다 저장", async () => {
    expect(await otherCardEcho(test, true)).toEqual({ afterReceive: "가나", savedText: "가나다" });
  });
  it("늦은 자기 저장본에도 가나 유지·가나다 저장", async () => {
    expect(await otherCardEcho(test)).toEqual({ afterReceive: "가나", savedText: "가나다" });
  });
});

async function savedTextBoard() {
  const first = makeScene({ id: "text", kind: "text", x: 0, y: 0, text: "" }), a = board(first);
  await a.render();
  const edit = (text: string) => act(async () => {
    expect(a.actions.current!.commitDocument({ type: "editNodeText", cardId: "text", text })).toBe(true);
  });
  await edit("가"); await tick(400);
  return { ...a, first, edit, echo: a.saves[0], text: () => a.screen.current!.snapshot().cards[0].text };
}

describe("U20 출처·기준선 경계", () => {
  it("같은 내용의 자기 사본은 판 배열을 교체하거나 중복 저장을 만들지 않는다", async () => {
    const a = await savedTextBoard(), before = a.screen.current!.snapshot();
    expect(a.echo.cards).not.toBe(before.cards);
    await a.render(a.echo);
    const after = a.screen.current!.snapshot();
    expect(after.cards).toBe(before.cards); expect(after.edges).toBe(before.edges); expect(after.groups).toBe(before.groups);
    await act(async () => { a.actions.current!.flushPending(); });
    expect(a.saves).toHaveLength(1);
  });

  it.each(["cards", "edges", "groups"] as const)("%s 출처가 없는 수신은 자기 저장으로 버리지 않는다", async field => {
    const a = await savedTextBoard(); await a.edit("가나");
    const external = { ...a.echo, [field]: structuredClone(a.echo[field]) };
    await a.render(external);
    expect(a.text()).toBe("가");
    expect(a.screen.current!.snapshot().cards).toBe(external.cards);
  });

  it("서로 다른 자기 저장의 배열을 섞은 본문은 버리지 않는다", async () => {
    const a = await savedTextBoard(); await a.edit("가나"); await tick(400);
    const mixed = { ...a.echo, edges: a.saves[1].edges, groups: a.saves[1].groups };
    await a.render(mixed);
    expect(a.text()).toBe("가");
  });

  it("전역 출처가 있어도 이 세션이 발신하지 않은 저장본은 반영한다", async () => {
    const a = await savedTextBoard(); await a.edit("가나");
    let foreign!: Scene;
    writeSceneSnapshot({ accountNamespace: getAccountNamespace(), sceneId: a.first.id },
      { ...a.first, cards: [{ ...a.first.cards[0], text: "다른 발신자" }] }, (_id, copied) => {
        foreign = { ...a.first, ...copied }; return true;
      });
    await a.render(foreign);
    expect(a.text()).toBe("다른 발신자");
    await a.render(a.echo);
    expect(a.text()).toBe("다른 발신자"); // 그 뒤 옛 자기 사본도 외부 변경을 되감지 않는다.
  });

  it("씬 전환·재진입 때 옛 발신 기록으로 새 본문을 거르지 않는다", async () => {
    const a = await savedTextBoard();
    await a.render({ ...a.first, id: "other-scene", cards: [{ ...a.first.cards[0], text: "다른 씬" }] });
    expect(a.text()).toBe("다른 씬");
    await a.render(a.echo); expect(a.text()).toBe("가");
    // 같은 ID로 돌아온 뒤에도 이전 열기의 사본은 이 세션의 새 발신이 아니다.
    await a.edit("새 초안");
    await a.render({ ...a.first, cards: [{ ...a.first.cards[0], text: "외부 본문" }] });
    await a.render(a.echo); expect(a.text()).toBe("가");
  });

  it("늦은 사본이 최신 Undo 기준선과 Ctrl+Z·Ctrl+Shift+Z를 되감지 않는다", async () => {
    const a = await savedTextBoard();
    await a.edit("가나"); await tick(400);
    await a.render(a.saves[1]); await a.render(a.echo);
    const key = (shiftKey = false) => act(async () => {
      query(a.host, ".scene-board").dispatchEvent(new KeyboardEvent("keydown", { key: "z", ctrlKey: true, shiftKey, bubbles: true, cancelable: true }));
    });
    await key(); expect(a.text()).toBe("가");
    await key(true); expect(a.text()).toBe("가나");
    await a.render(a.echo); expect(a.text()).toBe("가나");
    await a.edit("가나다"); await tick(400);
    await key(); expect(a.text()).toBe("가나");
  });
});
