// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { KtCard } from "../src/components/scene/cards/KtCard";
import { setHubFeatures } from "../src/lib/hubFeatures";
import { applyCanvasEdit } from "../src/features/canvas/edits";
import { planAutoConnections } from "../src/lib/sceneAutoConnect";
import { canConnect, resolveEdgeRole } from "../src/lib/sceneEdges";
import { KT_FILLED_MS, KT_MOCK_WAIT_MS, ktShotUrl, resolveKtInputs, runKtMock } from "../src/lib/sceneKt";
import { exportSceneText, parseSceneImport, sceneExportVersion, type Scene, type SceneCard, type SceneCardKind, type SceneEdge } from "../src/lib/scenes";
import { unifiedPorts } from "../src/lib/unifiedBoardGeometry";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const at = (id: string, kind: SceneCardKind, extra: Partial<SceneCard> = {}): SceneCard => ({ id, kind, x: 0, y: 0, ...extra });
const kt = (ktCfg: SceneCard["ktCfg"] = { targetId: "mock-ok" }) => at("kt", "kt", { x: 400, w: 200, h: 154, ktCfg });
const model = (params: Record<string, string | number | boolean> = { aspect_ratio: "16:9", duration: 5, resolution: "720p" }, id = "seedance_2_5") =>
  at("m", "model", { modelCfg: { model: id, modelName: "Seedance 2.5", params } });
const image = { file_path: "https://x.test/a.png", type: "image" };
const link = (from: string, to = "kt"): SceneEdge => ({ id: from + ">" + to, from, to });
const resolve = (card: SceneCard, others: SceneCard[], edges = others.map(item => link(item.id))) =>
  resolveKtInputs(card, new Map([card, ...others].map(item => [item.id, item])), edges);

describe("KT 노드 입력", () => {
  it("연결한 값을 읽고 Text 는 위에서 아래, 같은 높이면 왼쪽부터 합친다", () => {
    const got = resolve(kt(), [model({ aspect_ratio: "auto", duration: "8", resolution: "1080p", generate_audio: false }), at("r", "reference", { refs: [image] }),
      at("t2", "text", { y: 50, text: "둘째\n줄" }), at("t1", "text", { y: 10, text: "첫째" })]);
    expect(got).toMatchObject({ issues: [], prompt: "첫째\n둘째\n줄", ratio: "adaptive", duration: 8, resolution: "1080p", ignored: ["generate_audio"],
      model: { id: "dreamina-seedance-2-5-260628" }, locked: { model: true, ratio: true, duration: true, resolution: true } });
    expect(got.image).toEqual(image);
  });

  it.each<[string, SceneCard, SceneCard[]]>([
    ["대상 샷 필요", kt({}), [at("t", "text", { text: "a" })]],
    ["대상 샷 필요", kt({ targetId: "real-3" }), [at("t", "text", { text: "a" })]],
    ["프롬프트나 이미지 필요", kt(), []],
    ["연결한 Text가 비었음", kt(), [at("t", "text", { text: " " }), at("r", "reference", { refs: [image] })]],
    ["Model은 하나만", kt(), [model(), { ...model(), id: "m2" }]],
    ["Model 설정 필요", kt(), [at("m", "model")]],
    ["KT에 없는 모델", kt(), [model({}, "kling3_0")]],
    ["KT에 없는 모델", kt(), [model({}, "constructor")]],
    ["KT에 없는 비율", kt(), [model({ aspect_ratio: "2:1" })]],
    ["길이는 4~30초", kt(), [model({ duration: "길게" })]],
    ["길이는 4~30초", kt({ targetId: "mock-ok", duration: 3 }), []],
    ["KT에 없는 해상도", kt(), [model({ resolution: "8k" })]],
    ["영상 수정 모드는 못 씀", kt(), [model({ mode: "video_edit" })]],
    ["길이는 4~30초", kt(), [model({ duration: "0x10" })]],
    ["Draft 완성은 못 씀", kt(), [model({ draft: false, draft_job_id: "old-job" })]],
    ["Reference가 비었음", kt(), [at("r", "reference", { refs: [{ file_path: "", type: "image" }] })]],
    ["이미지만 넣을 수 있음", kt(), [at("r", "reference", { refs: [{ ...image, type: "other" }] })]],
    ["이미지 역할 고르기", kt({ targetId: "mock-ok", imageRole: "last_frame" as never }), [at("r", "reference", { refs: [image] })]],
    ["이미지만 넣을 수 있음", kt(), [at("r", "reference", { refs: [{ ...image, type: "" }] })]],
    ["길이는 4~30초", kt({ targetId: "mock-ok", duration: null as never }), []],
    ["길이는 4~30초", kt({ targetId: "mock-ok", duration: [5] as never }), []],
    ["KT에 없는 비율", kt({ targetId: "mock-ok", ratio: ["16:9"] as never }), []],
    ["이미지는 한 장만", kt(), [at("r", "reference", { refs: [image, image] })]],
    ["이미지는 한 장만", kt(), [at("r", "reference", { refs: [image] }), at("r2", "reference")]],
    ["Reference가 비었음", kt(), [at("r", "reference")]],
    ["이미지만 넣을 수 있음", kt(), [at("r", "reference", { refs: [{ file_path: "https://x.test/a.mp4", type: "video" }] })]],
    ["첫 프레임은 비율 자동만", kt({ targetId: "mock-ok", imageRole: "first_frame", ratio: "16:9" }), [at("r", "reference", { refs: [image] })]],
    ["@이미지 표기는 못 씀", kt(), [at("t", "text", { text: "@image1 처럼" })]],
    ["쓸 수 없는 연결이 있음", kt(), [at("g", "generation"), at("t", "text", { text: "a" })]],
  ])("%s", (issue, card, others) => expect(resolve(card, others).issues).toContain(issue));

  it("다른 노드가 이어진 Text 는 값을 추측하지 않고 막는다", () => {
    const others = [at("t", "text", { text: "a" }), at("c", "comfy")];
    expect(resolve(kt(), others, [link("t"), link("c", "t")]).issues).toEqual(["다른 노드가 이어진 Text는 못 씀"]);
  });
});

const SHOT = "http://10.44.12.1:8080/projects/3/sequences/3/shots/3";
it("KT 샷 주소만 진짜 대상으로 받는다", () => {
  expect(ktShotUrl(` ${SHOT}/?tab=1 `)).toBe(SHOT);
  for (const bad of ["", null, 3, SHOT.replace("10.44.12.1", "10.44.12.1.evil.test"), SHOT.replace(":8080", ""), SHOT + "/edit", "https" + SHOT.slice(4), SHOT.replace("//", "//a@")])
    expect(ktShotUrl(bad)).toBeNull();
  expect(resolve(kt({ targetId: SHOT }), [at("t", "text", { text: "a" })])).toMatchObject({ issues: [], target: { id: SHOT, real: true } });
});

describe("KT 노드 연결·저장", () => {
  it("Model·Reference·Text 만 들어오고 나가는 선은 없다", () => {
    const kinds: SceneCardKind[] = ["reference", "generation", "text", "set", "model", "list", "view", "output", "input", "head", "render", "comfy", "memo", "table", "stroke", "page", "kt"];
    const empty = new Map<string, SceneCard>();
    expect(kinds.filter(kind => canConnect(at("a", kind), kt(), empty, []))).toEqual(["reference", "text", "model"]);
    expect(kinds.filter(kind => canConnect(kt(), at("b", kind), empty, []))).toEqual([]);
    expect(["m", "r", "t"].map((id, i) => {
      const from = at(id, (["model", "reference", "text"] as const)[i]);
      return resolveEdgeRole(link(id), new Map([[id, from], ["kt", kt()]]), {}, []);
    })).toEqual(["model", "ref", "text"]);
  });

  it("'c' 자동 연결이 세 종류를 KT 로 잇는다", () => {
    const cards = [model(), at("r", "reference", { refs: [image] }), at("t", "text", { text: "a" }), kt()];
    expect(planAutoConnections(cards, new Map(cards.map(card => [card.id, card])), []).sort()).toEqual([["m", "kt"], ["r", "kt"], ["t", "kt"]]);
  });

  // 다른 카드가 함께면 그 카드들의 연결은 KT 를 안 고른 것과 같고, 앞 노드가 이어진 Text 는 KT 에 잇지 않는다
  it.each<[string, SceneCardKind[], SceneEdge[]]>([
    ["New", ["reference", "text", "generation"], []],
    ["Comfy·Render", ["reference", "text", "comfy", "render"], []],
    ["빈 List", ["text", "list"], []],
    ["이미 이어진 Text 와 View", ["text", "view"], [link("x", "text")]],
  ])("자동 연결에 KT 를 더해도 그대로다: %s", (_, kinds, edges) => {
    const rest = kinds.map(kind => at(kind, kind, kind === "reference" ? { refs: [image] } : {}));
    const byId = new Map([...rest, at("x", "reference", { refs: [image] }), kt()].map(card => [card.id, card]));
    const plan = planAutoConnections([...rest, kt()], byId, edges);
    const without = planAutoConnections(rest, byId, edges);
    expect(without.length).toBeGreaterThan(0);
    expect(plan.filter(([, to]) => to !== "kt")).toEqual(without);
    expect(plan).not.toContainEqual(["text", "kt"]);
  });

  it("누름 판정의 입력점은 세 칸이고 출력점은 없다", () => {
    const ports = unifiedPorts(kt(), { x: 400, y: 0, w: 200, h: 154 }, 1, 24, lane => ({ model: -26, ref: 0, text: 26, set: 0 })[lane]);
    expect(ports.map(port => [port.part, port.role, port.y])).toEqual([["in", "model", 51], ["in", "ref", 77], ["in", "text", 103]]);
  });

  it("설정은 편집 명령으로만 바뀌고, 저장·불러오기에 남으며, 같은 값은 되돌리기 칸을 만들지 않는다", () => {
    const made = applyCanvasEdit({ cards: [], edges: [], groups: [] }, { type: "createNode", id: "kt", kind: "kt", position: { x: 1, y: 2 } }, {})!.snapshot;
    expect(made.cards[0]).toMatchObject({ kind: "kt", w: 200, h: 154, ktCfg: {} });
    const edited = applyCanvasEdit(made, { type: "editKtConfig", cardId: "kt", patch: { ratio: "1:1" } }, {})!.snapshot;
    expect(edited.cards[0].ktCfg).toEqual({ ratio: "1:1" });
    expect(applyCanvasEdit(edited, { type: "editKtConfig", cardId: "kt", patch: { ratio: "1:1" } }, {})).toBeNull();
    const scene = { id: "s", name: "s", created_at: 0, ...edited } as unknown as Scene;
    expect(sceneExportVersion(scene)).toBe(2);
    expect(parseSceneImport(exportSceneText(scene)).cards[0].ktCfg).toEqual({ ratio: "1:1" });
    const broken = JSON.parse(exportSceneText(scene));
    broken.scene.cards[0].ktCfg = { ratio: 3, duration: "x", imageRole: "last_frame", targetId: "mock-ok" };
    // 잘못된 값은 기본값으로 바뀌어 보내지지 않고 막힌다
    expect(resolve(parseSceneImport(JSON.stringify(broken)).cards[0], [at("t", "text", { text: "a" })]).issues).toEqual(["KT에 없는 비율", "길이는 4~30초"]);
    // 손으로 고친 파일의 KT 출력 선은 버리고, 잘못 적힌 칸은 소스 종류로 바로잡는다
    broken.scene.cards.push(at("t", "text", { text: "a" }), at("g", "generation"));
    broken.scene.edges = [link("kt", "g"), { ...link("t"), role: "model" }];
    const loaded = parseSceneImport(JSON.stringify(broken));
    expect(loaded.edges.map(edge => edge.id)).toEqual(["t>kt"]);
    expect(resolveEdgeRole(loaded.edges[0], new Map(loaded.cards.map(card => [card.id, card])), {}, [])).toBe("text");
  });
});

describe("KT 카드 화면(모의)", () => {
  let host: HTMLDivElement, root: Root;
  const fetchSpy = vi.fn();
  beforeEach(() => { vi.stubGlobal("fetch", fetchSpy); host = document.createElement("div"); document.body.append(host); root = createRoot(host); });
  afterEach(() => { act(() => root.unmount()); host.remove(); expect(fetchSpy).not.toHaveBeenCalled(); vi.unstubAllGlobals(); });
  const text = at("t", "text", { text: "노을" });
  const draw = (sceneId: string, card = kt(), open = true, others = [text]) => act(() => root.render(
    <KtCard card={card} sceneId={sceneId} cardsById={new Map([card, ...others].map(item => [item.id, item]))} edges={others.map(item => link(item.id))}
      laneDelta={() => 0} open={open} onConfig={() => {}} />));
  const button = (name: string, within: ParentNode = document) => [...within.querySelectorAll("button")].find(item => item.textContent === name)!;
  const press = (item: HTMLElement) => act(() => item.click());
  const dialog = () => document.querySelector<HTMLElement>('[role="alertdialog"]');

  it("빠진 것이 있으면 두 단추를 막는다", () => {
    draw("a", kt(), true, []);
    expect(host.textContent).toContain("프롬프트나 이미지 필요");
    expect(host.querySelector(".scene-genempty-logo")).toBeNull();
    draw("a", kt({}));
    expect(host.textContent).toContain("대상 샷 필요");
    draw("a", kt({}), true, []); // 갓 만든 카드 = 글 없이 마크만
    expect(host.querySelector(".scene-genempty-logo")).not.toBeNull();
    expect(host.querySelector(".scene-kt-face")!.textContent).toBe("");
    expect([button("KT 입력").disabled, button("KT 생성 요청").disabled]).toEqual([true, true]);
    expect(button("미리보기")).toBeUndefined(); // Jay 2026-12-23 뺌 — 보낼 값은 생성 요청 확인 창에서 본다
  });

  it("KT 로 넘기지 않는 값은 확인 창에 적는다", () => {
    draw("g", kt(), true, [text, at("m", "model", { modelCfg: { model: "seedance_2_5", modelName: "Seedance 2.5", params: { generate_audio: true } } as never })]);
    press(button("KT 생성 요청"));
    expect(dialog()!.textContent).toContain("안 넘김");
  });

  it("생성 요청은 확인 창에서 한 번 더 눌러야 등록되고, 값이 바뀌면 상태가 풀린다", () => {
    draw("b");
    press(button("KT 입력"));
    expect(host.textContent).toContain("KT에 입력 끝");
    press(button("KT 생성 요청"));
    press(button("취소", dialog()!));
    expect(host.textContent).toContain("KT에 입력 끝");
    press(button("KT 생성 요청"));
    expect(dialog()!.textContent).toContain("금액을 확인하지 못함");
    press(button("생성 요청", dialog()!));
    expect(host.querySelector(".scene-genloading-logo")?.getAttribute("alt")).toContain("KT 큐에 등록됨");
    draw("b", kt({ targetId: "mock-ok", duration: 9 }));
    expect(host.querySelector(".scene-genloading-logo")).toBeNull();
  });

  it("접수를 모르면 같은 값을 다시 보내지 못한다 · 실패는 다시 할 수 있다", () => {
    draw("c", kt({ targetId: "mock-unknown" }));
    press(button("KT 생성 요청")); press(button("생성 요청", dialog()!));
    expect(host.textContent).toContain("확인 필요");
    expect([button("KT 입력").disabled, button("KT 생성 요청").disabled]).toEqual([true, true]);
    expect(runKtMock("c", "kt", "submit", resolve(kt({ targetId: "mock-unknown" }), [text]))).toBe(false);
    // 다른 값을 입력한 뒤 되돌아와도 여전히 막힌다. 입력만 한 앞 값은 KT 화면에 없으니 잊는다
    draw("c", kt({ targetId: "mock-ok" })); press(button("KT 입력"));
    draw("c", kt({ targetId: "mock-ok", duration: 9 })); press(button("KT 입력"));
    draw("c", kt({ targetId: "mock-ok" })); expect(host.textContent).not.toContain("KT에 입력 끝");
    draw("c", kt({ targetId: "mock-unknown" }));
    expect(button("KT 생성 요청").disabled).toBe(true);
    draw("d", kt({ targetId: "mock-fail" }));
    press(button("KT 생성 요청")); press(button("생성 요청", dialog()!));
    expect(host.textContent).toContain("실패");
    expect(button("KT 생성 요청").disabled).toBe(false);
  });

  it("보이는 그림은 따로 저장된 작은 그림이 아니라 보낼 파일이다", () => {
    draw("f", kt(), true, [at("r", "reference", { refs: [{ ...image, file_path: "/media/a.png", thumb: "/media/b.png" }] })]);
    press(button("KT 생성 요청"));
    const sources = [...document.querySelectorAll("img")].map(item => item.src);
    expect(sources).toHaveLength(3);
    expect(sources.every(src => src.includes("a.png") && !src.includes("b.png"))).toBe(true);
  });

  it("등록한 요청마다 결과가 하나씩 쌓이고, 새 결과가 보이며, 창에서 다른 것을 고를 수 있다", () => {
    vi.useFakeTimers();
    try {
      const submit = () => { press(button("KT 생성 요청")); press(button("생성 요청", dialog()!)); };
      const wait = (ms: number) => act(() => { vi.advanceTimersByTime(ms); });
      const badge = () => host.querySelector<HTMLElement>(".scene-multi-badge");
      const face = () => host.querySelector(".scene-kt-face")!.textContent;
      draw("h");
      submit();
      wait(KT_MOCK_WAIT_MS / 2);
      submit(); // 기다리는 중에 같은 값을 한 번 더
      wait(KT_MOCK_WAIT_MS / 2);
      expect(face()).toContain("모의 결과 1"); // 먼저 끝난 것은 바로 보인다
      expect(face()).toContain("KT 큐에 등록됨"); // 하나가 아직 남음
      const mark = () => host.querySelector(".scene-kt-state.over .scene-genloading-logo");
      expect(mark()).not.toBeNull(); // 앞 결과 위에서 마크가 깜박인다
      expect(badge()).toBeNull();
      wait(KT_MOCK_WAIT_MS / 2);
      expect(face()).toContain("모의 결과 2");
      expect(badge()!.textContent).toBe("2");
      expect(mark()).toBeNull();
      draw("h", kt({ targetId: "mock-ok", duration: 9 })); // 값을 바꿔도 결과는 남고 이어서 쌓인다
      expect(face()).toContain("모의 결과 2");
      submit();
      wait(KT_MOCK_WAIT_MS);
      expect(face()).toContain("모의 결과 3");
      press(badge()!);
      const box = document.querySelector<HTMLElement>('[role="dialog"]')!;
      expect([...box.querySelectorAll(".scene-kt-foot")].map(item => item.textContent!.slice(0, 7))).toEqual(["모의 결과 3", "모의 결과 2", "모의 결과 1"]);
      press([...box.querySelectorAll<HTMLElement>(".scene-varpop-rep")][1]);
      expect(face()).toContain("모의 결과 1");
      press(box.querySelector<HTMLElement>(".folder-peek-x")!);
      expect(document.querySelector('[role="dialog"]')).toBeNull();
      draw("h", kt({ targetId: "mock-fail" })); // 실패는 쌓이지 않는다
      submit();
      wait(KT_MOCK_WAIT_MS);
      expect(badge()!.textContent).toBe("3");
      // 실패·준비 안 됨이어도 고른 결과는 보이고 상태는 함께 적힌다
      press(badge()!);
      press(document.querySelector<HTMLElement>(".scene-varpop-rep")!);
      expect(face()).toContain("모의 결과 3");
      expect(face()).toContain("실패");
      draw("h", kt({}));
      expect(face()).toContain("모의 결과 3");
      expect(face()).toContain("대상 샷 필요");
      // 카드 id 가 같은 다른 캔버스로 바꾸면 창이 남지 않고, 돌아와도 닫혀 있다
      draw("h2");
      expect(document.querySelector('[role="dialog"]')).toBeNull();
      draw("h");
      expect(document.querySelector('[role="dialog"]')).toBeNull();
    } finally { vi.useRealTimers(); }
  });

  it("진짜 샷은 KT 입력만 실제로 보내고, 생성 요청은 막고, 모의 결과를 보이지 않는다", async () => {
    setHubFeatures(["kt_fill_v1"]);
    const real = kt({ targetId: SHOT, duration: 6 });
    const picture = at("r", "reference", { refs: [{ ...image, file_path: "/media/a.png" }] });
    const flush = () => act(async () => { await new Promise(done => setTimeout(done, 0)); });
    vi.useFakeTimers();
    draw("i"); press(button("KT 생성 요청")); press(button("생성 요청", dialog()!));
    act(() => { vi.advanceTimersByTime(KT_MOCK_WAIT_MS); });
    vi.useRealTimers();
    expect(host.textContent).toContain("모의 결과 1");
    draw("i", real, true, [text, picture]);
    expect(host.querySelector(".scene-kt-face")!.textContent).not.toContain("모의");
    expect(button("KT 생성 요청").disabled).toBe(true);
    const notice = host.querySelector("[role=status]")!;
    expect(notice.textContent).toBe("입력하는 동안 KT 창을 건드리지 마세요");
    let answer!: (res: Response) => void;
    fetchSpy.mockImplementation((url: string) => url === "/api/app-windows/kt-fill" ? new Promise(done => { answer = done; }) : Promise.resolve(new Response("png")));
    press(button("KT 입력")); await flush();
    expect(host.querySelector(".scene-genloading-logo")?.getAttribute("alt")).toContain("KT에 입력하는 중");
    expect(button("KT 입력").disabled).toBe(true);
    expect(host.querySelector("[role=status]")).toBe(notice); // 같은 칸의 글만 바뀌어야 화면 읽기 프로그램이 읽는다
    expect(notice.textContent).toContain("KT에 입력하는 중");
    const sent = fetchSpy.mock.calls.filter(([url]) => url === "/api/app-windows/kt-fill");
    expect(sent).toHaveLength(1);
    expect(sent[0][1].headers["X-MVHub-Expect-Account"]).toBeTruthy();
    expect(JSON.parse(sent[0][1].body.get("spec"))).toEqual({ url: SHOT, model: "dreamina-seedance-2-5-260628", ratio: "adaptive", duration: 6, resolution: "720p", prompt: "노을", image_role: "reference_image" });
    expect(sent[0][1].body.get("image")).toBeInstanceOf(Blob);
    answer(new Response(JSON.stringify({ detail: "KT에 들어간 값이 카드와 다름" }), { status: 502, headers: { "Content-Type": "application/json" } })); await flush();
    expect(host.textContent).toContain("KT에 들어간 값이 카드와 다름");
    press(button("KT 입력")); await flush(); // 입력 실패는 다시 누를 수 있다
    answer(new Response("{}")); await flush();
    expect(host.textContent).toContain("생성은 KT 화면에서 누름");
    vi.useFakeTimers(); // '입력 끝'은 몇 초 뒤 사라지고 원래 카드로 돌아간다. 그 전에 다시 누르면 앞의 시계가 새 상태를 지우지 않는다
    press(button("KT 입력")); await act(() => vi.advanceTimersByTimeAsync(0));
    answer(new Response("{}")); await act(() => vi.advanceTimersByTimeAsync(0));
    expect(host.textContent).toContain("KT에 입력 끝");
    act(() => { vi.advanceTimersByTime(KT_FILLED_MS - 1); });
    press(button("KT 입력")); await act(() => vi.advanceTimersByTimeAsync(1));
    expect(host.querySelector(".scene-genloading-logo")?.getAttribute("alt")).toContain("KT에 입력하는 중");
    draw("j", kt({ targetId: SHOT, duration: 7 })); // 창은 하나라 다른 카드도 한 번에 하나만 보낸다
    const before = fetchSpy.mock.calls.length;
    press(button("KT 입력")); await act(() => vi.advanceTimersByTimeAsync(0));
    expect(host.textContent).toContain("다른 KT 입력이 진행 중");
    expect(fetchSpy.mock.calls.length).toBe(before);
    draw("i", real, true, [text, picture]);
    answer(new Response("{}")); await act(() => vi.advanceTimersByTimeAsync(0));
    expect(host.textContent).toContain("KT에 입력 끝");
    act(() => { vi.advanceTimersByTime(KT_FILLED_MS); });
    expect(host.textContent).not.toContain("KT에 입력 끝");
    expect(host.querySelector(".scene-kt-foot")).not.toBeNull();
    vi.useRealTimers();
    fetchSpy.mockReset();
    setHubFeatures([]); // 옛 허브에는 보내지 않는다
    press(button("KT 입력")); await flush();
    expect(host.textContent).toContain("업데이트해야 함");
  });

  it("샷 주소 칸은 맞는 주소만 저장하고, 틀린 글이면 앞 주소를 남기지 않는다", () => {
    let card = kt({ targetId: "mock-ok" });
    const show = () => act(() => root.render(<KtCard card={card} sceneId="k" cardsById={new Map([[card.id, card], [text.id, text]])} edges={[link("t")]} laneDelta={() => 0} open
      onConfig={(_, patch) => { card = { ...card, ktCfg: { ...card.ktCfg, ...patch } }; }} />));
    const field = () => host.querySelector<HTMLInputElement>('[aria-label="KT 샷 주소"]');
    const enter = (item: HTMLInputElement | HTMLSelectElement, value: string, kind: string) => {
      act(() => { Object.getOwnPropertyDescriptor(Object.getPrototypeOf(item), "value")!.set!.call(item, value); item.dispatchEvent(new Event(kind, { bubbles: true })); }); show();
    };
    show();
    expect(field()).toBeNull();
    enter(host.querySelector<HTMLSelectElement>('[aria-label="대상 샷"]')!, "url", "change");
    enter(field()!, SHOT + "/", "input");
    expect(card.ktCfg!.targetId).toBe(SHOT);
    enter(field()!, SHOT + "/x", "input");
    expect([card.ktCfg!.targetId, field()!.value, field()!.className]).toEqual(["", SHOT + "/x", "bad"]);
    expect(host.textContent).toContain("대상 샷 필요");
  });

  it("고르지 않았거나 편집할 수 없으면 단추가 없다", () => {
    draw("e", kt(), false);
    expect(host.querySelector("button")).toBeNull();
  });
});
