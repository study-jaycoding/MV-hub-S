// @vitest-environment jsdom
// KT 노드의 이미지 변환(Nano Banana 3) — 기록 docs/status/캔버스_KT노드_v2_2026-12-23.md
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { KtCard } from "../src/components/scene/cards/KtCard";
import { setConnectionKey } from "../src/lib/accountScope";
import { setHubFeatures } from "../src/lib/hubFeatures";
import { planAutoConnections } from "../src/lib/sceneAutoConnect";
import { ktFingerprint, resolveKtInputs, type KtCatalog } from "../src/lib/sceneKt";
import type { SceneCard, SceneCardKind, SceneEdge } from "../src/lib/scenes";
import { textNodeRefs } from "../src/lib/textNodeRefs";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const SHOT = "http://10.44.12.1:8080/projects/3/sequences/3/shots/3";
const MODEL = "gemini-nano-banana-3:i2i";
const at = (id: string, kind: SceneCardKind, extra: Partial<SceneCard> = {}): SceneCard => ({ id, kind, x: 0, y: 0, ...extra });
const link = (from: string, to: string): SceneEdge => ({ id: from + ">" + to, from, to });
const picture = { file_path: "/media/a.png", type: "image", name: "same" };
const PARAMS = { aspect_ratio: "16:9", resolution: "1k", output_format: "png", background: "auto", thinking_level: "medium" };
const model = (params: Record<string, string | number | boolean> = PARAMS, id = "nano_banana_3", modelName = "Nano Banana 3") => at("m1", "model", { modelCfg: { model: id, modelName, params } as never });
const kt = (ktCfg: SceneCard["ktCfg"] = { targetId: SHOT }) => at("kt1", "kt", { x: 400, w: 200, h: 154, ktCfg });
const text = (value: string) => at("t1", "text", { text: value });
const LINE = "@image1 이 사막에서 모래를 뚫고 나오는 클로즈업샷.";
const EDGES = [link("r1", "kt1"), link("r1", "t1"), link("t1", "kt1"), link("m1", "kt1")];
const cards = (change: Partial<Record<"r" | "t" | "m" | "kt", SceneCard>> = {}, extra: SceneCard[] = []) =>
  [change.r ?? at("r1", "reference", { refs: [picture] }), change.t ?? text(LINE), change.m ?? model(), change.kt ?? kt(), ...extra];
const resolve = (list = cards(), edges = EDGES, catalog?: KtCatalog | null) => {
  const byId = new Map(list.map(card => [card.id, card]));
  return resolveKtInputs(byId.get("kt1")!, byId, edges, catalog);
};
const catalog = (change: Partial<KtCatalog["models"][number]> = {}): KtCatalog => ({
  shots: [{ url: SHOT, names: ["MV", "sq_001", "c_001"] }], models: [{ id: MODEL, blocked: false, ratios: ["16:9", "1:1"], resolutions: ["1K", "2K"], ...change }],
});

describe("KT 이미지 모드 입력", () => {
  it("작업서의 시험 자료 — 같은 Reference 가 Text 와 KT 에 이어져도 한 장이고 번호는 그 원본이다", () => {
    const list = cards(), got = resolve(list);
    expect(got).toMatchObject({ issues: [], kind: "image", model: { id: MODEL, label: "Nano Banana 3" }, image: picture, imageRole: "reference_image", ratio: "16:9", resolution: "1K",
      format: "png", background: "auto", prompt: "【Image 1】 이 사막에서 모래를 뚫고 나오는 클로즈업샷.", ignored: [] });
    expect(resolve(cards(), EDGES.filter(edge => edge.to !== "t1")).prompt).toBe(got.prompt);
    expect(list[1].text).toBe(LINE); // 저장된 글은 그대로
    expect(resolve(cards({ t: text("<<<image1>>> 와 @IMAGE1\n 끝") })).prompt).toBe("【Image 1】 와 【Image 1】\n 끝");
  });

  const other = at("r2", "reference", { y: -5, refs: [picture] });
  it.each<[string, SceneCard[], SceneEdge[]]>([
    ["Text와 KT의 이미지가 다름", cards({}, [other]), [link("r1", "kt1"), link("r2", "t1"), link("t1", "kt1"), link("m1", "kt1")]], // 파일·이름이 같아도 다른 카드
    ["Text와 KT의 이미지가 다름", cards({}, [other]), [...EDGES, link("r2", "t1")]],
    ["다른 노드가 이어진 Text는 못 씀", cards({}, [at("g", "generation")]), [...EDGES, link("g", "t1")]],
    ["다른 노드가 이어진 Text는 못 씀", cards({}, [at("l", "list")]), [...EDGES, link("l", "t1")]],
    ["@image2에 맞는 이미지 없음", cards({ t: text("@image2") }), EDGES],
    ["@simage1은 못 씀", cards({ t: text("@simage1") }), EDGES],
    ["@video1에 맞는 영상 없음", cards({ t: text("@video1") }), EDGES],
    ["@이미지 표기는 못 씀", cards({ t: text("@image_1") }), EDGES],
    ["【Image】는 직접 못 씀", cards({ t: text("【Image 1】") }), EDGES],
    ["여러 파일이나 영상은 MV Hub 업데이트 필요", cards({ r: at("r1", "reference", { refs: [picture, picture] }) }), EDGES],
    ["@image1에 맞는 이미지 없음", cards(), [link("t1", "kt1"), link("m1", "kt1")]],
    ["Reference가 비었음", cards({ r: at("r1", "reference") }), EDGES], // 빈 Reference 를 글만으로 만들기로 바꾸지 않는다
    ["프롬프트 필요", cards(), [link("r1", "kt1"), link("m1", "kt1")]],
    ["KT에 없는 비율", cards({ m: model({ ...PARAMS, aspect_ratio: "2:1" }) }), EDGES],
    ["KT에 없는 해상도", cards({ m: model({ ...PARAMS, resolution: "720p" }) }), EDGES],
    ["Model의 해상도 값이 서로 다름", cards({ m: model({ ...PARAMS, image_size: "2K" }) }), EDGES],
    ["KT에 없는 출력 형식", cards({ m: model({ ...PARAMS, output_format: "svg" }) }), EDGES],
    ["KT에 없는 배경", cards({ m: model({ ...PARAMS, background: "constructor" }) }), EDGES],
    ["투명 배경은 png만", cards({ m: model({ ...PARAMS, background: "transparent", output_format: "jpg" }) }), EDGES],
    ["생각 수준은 보통만", cards({ m: model({ ...PARAMS, thinking_level: "high" }) }), EDGES],
    ["KT에 없는 검색 참고", cards({ m: model({ ...PARAMS, enable_web_search: "maybe" }) }), EDGES],
  ])("%s", (issue, list, edges) => expect(resolve(list, edges).issues).toContain(issue));

  it("Reference 카드가 없으면 글만으로 만드는 KT 모델을 쓰고 이름에 적는다", () => {
    const got = resolve(cards({ t: text("노을") }), [link("t1", "kt1"), link("m1", "kt1")]);
    expect(got).toMatchObject({ issues: [], image: null, model: { id: "gemini-nano-banana-3", label: "Nano Banana 3 · 글만" } });
  });

  it("검색 참고는 Model 의 두 값에서 시작한다", () => {
    const of = (params: Record<string, boolean>, extras?: Record<string, string>) => { const got = resolve(cards({ m: model({ ...PARAMS, ...params }), kt: kt({ targetId: SHOT, extras }) })); expect(got.issues).toEqual([]); return [got.extras.grounding, got.given.grounding]; };
    expect([of({}), of({ enable_web_search: true }), of({ enable_image_search: true, enable_web_search: false }), of({ enable_image_search: true, enable_web_search: true }), of({ enable_web_search: false })])
      .toEqual([["off", undefined], ["web", "web"], ["image", "image"], ["web_image", "web_image"], ["off", "off"]]);
    expect(of({ enable_web_search: true }, { grounding: "off" })).toEqual(["off", "web"]);
  });

  it("Model 이 정하지 않은 값은 카드에서 고르고, 영상 값과 섞이지 않는다", () => {
    const cfg = { targetId: SHOT, ratio: "9:16", duration: 9, resolution: "1080p", imageRatio: "auto", imageSize: "4K", format: "jpeg", background: "opaque", imageRole: "first_frame" as const };
    expect(resolve(cards({ m: model({ enable_image_search: false }), kt: kt(cfg) }))).toMatchObject({ issues: [], ratio: "auto", resolution: "4K", format: "jpeg", background: "opaque", imageRole: "reference_image" });
    const video = resolve(cards({ m: model({}, "seedance_2_5", "Seedance 2.5"), kt: kt({ ...cfg, imageRole: "reference_image" }) }), EDGES.filter(edge => edge.to !== "t1"));
    expect(video).toMatchObject({ kind: "video", ratio: "9:16", duration: 9, resolution: "1080p" });
  });

  it("모르는 모델은 그 이름으로 막고 Seedance 로 바꾸지 않는다", () => {
    const got = resolve(cards({ m: model({}, "seedream_v5", "Seedream 5") }));
    expect(got.issues).toEqual(expect.arrayContaining(["KT에 없는 모델", "Seedream 5"]));
    expect([got.model, JSON.stringify(got).includes("Seedance"), JSON.stringify(got).includes("dreamina")]).toEqual([{ id: "", label: "Seedream 5" }, false, false]);
  });

  it("KT 에서 읽은 목록에 맞춘다. 아직 안 읽었으면 막지 않는다", () => {
    expect(resolve(cards(), EDGES, catalog())).toMatchObject({ issues: [], target: { label: "MV · sq_001 · c_001" } });
    expect(resolve(cards(), EDGES, catalog({ id: "other" })).issues).toContain("KT에 없는 모델");
    expect(resolve(cards(), EDGES, catalog({ blocked: true })).issues).toEqual(["KT가 지금 막은 모델"]);
    expect(resolve(cards(), EDGES, catalog({ ratios: ["1:1"], resolutions: ["2K"] })).issues).toEqual(["KT에 없는 비율", "KT에 없는 해상도"]);
    expect(resolve(cards(), EDGES, null).issues).toEqual(["KT 모델 목록을 못 읽음"]);
  });

  it("보낼 값이 하나라도 바뀌면 지문이 달라진다", () => {
    const lists = [cards(), ...[{ aspect_ratio: "1:1" }, { resolution: "2k" }, { output_format: "jpg" }, { background: "opaque" }].map(change => cards({ m: model({ ...PARAMS, ...change }) })),
      cards({ t: text("@image1 다른 글") }), cards({ r: at("r1", "reference", { refs: [{ ...picture, content_sha: "x" }] }) }), cards({ kt: kt({ targetId: SHOT + "4" }) })];
    expect(new Set(lists.map(list => ktFingerprint(resolve(list)))).size).toBe(lists.length);
  });
});

it("Text 의 번호 — 위에서 아래로 종류별, 리스트는 펼치고, 지운 생성물은 번호를 차지하지 않는다", () => {
  const list = [text(""), at("b", "reference", { y: 20, refs: [{ ...picture, type: "video" }, picture] }), at("a", "reference", { y: 10, refs: [picture] }),
    at("g", "generation", { y: 15, genId: "gone" }), at("l", "list", { y: 30 }), at("c", "reference", { refs: [picture] })];
  const edges = [link("b", "t1"), link("a", "t1"), link("g", "t1"), link("l", "t1"), link("c", "l")];
  expect(textNodeRefs("t1", new Map(list.map(card => [card.id, card])), edges, {}, new Set(["gone"])).map(item => [item.label, item.card.id, item.slot]))
    .toEqual([["@image1", "a", 0], ["@video1", "b", 0], ["@image2", "b", 1], ["@image3", "c", 0]]);
});

describe("'c' 자동 연결", () => {
  afterEach(() => setHubFeatures([]));
  const plan = (list: SceneCard[], edges: SceneEdge[]) => planAutoConnections(list, new Map(list.map(card => [card.id, card])), edges).filter(([from]) => from === "t1");
  it("KT 와 같은 Reference 가 이어진 Text 도 잇는다", () => {
    expect(plan(cards(), [link("r1", "t1")])).toEqual([["t1", "kt1"]]);
    expect(plan(cards({ m: model({}, "seedance_2_5") }), [link("r1", "t1")])).toEqual([["t1", "kt1"]]);
    expect(plan(cards(), [link("r1", "t1"), link("x", "t1")])).toEqual([]);
  });
  it("왼쪽 KT 의 결과가 이어진 Text 도 오른쪽 KT 에 잇고, KT 결과를 Text 에 저절로 잇지는 않는다", () => {
    setHubFeatures(["kt_result_v1"]);
    const before = at("k0", "kt", { x: 100, genId: "a" }), list = cards({}, [before]).filter(card => card.id !== "r1");
    const all = (edges: SceneEdge[]) => planAutoConnections(list, new Map(list.map(card => [card.id, card])), edges).map(([from, to]) => from + ">" + to);
    expect(all([link("k0", "t1")])).toEqual(expect.arrayContaining(["k0>kt1", "t1>kt1", "m1>kt1"]));
    expect(all([link("k0", "t1")])).not.toContain("t1>k0"); // 순환
    expect(all([link("x", "t1")])).not.toContain("k0>t1");
    // New → 왼쪽 KT 는 KT 끼리의 연결보다 먼저다
    const mixed = [before, { ...kt(), genId: "b" }, at("g", "generation", { x: 200, genId: "c" })];
    expect(planAutoConnections(mixed, new Map(mixed.map(card => [card.id, card])), [link("kt1", "g")])).toContainEqual(["g", "k0"]);
  });
});

describe("여러 참고 파일", () => {
  beforeEach(() => setHubFeatures(["kt_media_v1", "kt_library_v1"]));
  afterEach(() => setHubFeatures([]));
  const video = { type: "video", file_path: "/media/a.mp4" };
  const make = (id: string, images: number, videos: number, prompt = "노을") => resolve(cards({
    r: at("r1", "reference", { refs: [...Array(images).fill(picture), ...Array(videos).fill(video)] }),
    m: model({}, id), t: text(prompt),
  }));

  it.each<[string, number, number]>([
    ["nano_banana_3", 14, 0], ["seedream_5_5", 10, 0], ["happy_wan", 50, 10], ["happy_wan_prime", 50, 10],
    ["seedance_2_5", 30, 10], ["seedance_2_0", 9, 3], ["kling4_0", 10, 5], ["kling_4_0_flash", 10, 5],
  ])("%s 상한까지 받고 넘치면 막음", (id, images, videos) => {
    expect(make(id, images, videos).issues).toEqual([]);
    expect(make(id, images + 1, videos).issues).not.toEqual([]);
    expect(make(id, images, videos + 1).issues).not.toEqual([]);
  });

  it("Seedance는 영상과 섞여도 종류별 번호를 쓰고 옛 허브와 첫 프레임은 한 장만 받는다", () => {
    expect(make("seedance_2_5", 3, 2, "@image3 @video2 @image1")).toMatchObject({ issues: [], prompt: "【Image 3】 【Video 2】 【Image 1】" });
    expect(resolve(cards({ m: model({}, "seedance_2_0"), kt: kt({ targetId: SHOT, imageRole: "first_frame" }),
      r: at("r1", "reference", { refs: [picture, picture] }) })).issues).toContain("이미지는 최대 1장");
    setHubFeatures(["kt_media_v1"]);
    expect(make("seedance_2_0", 2, 0).issues).toContain("Seedance는 이미지 한 장만");
    expect(make("seedance_2_5", 1, 1).issues).toEqual([]);
  });

  it("Text마다 원본의 자리로 번호를 맞추고 List 순서와 같은 파일의 다른 카드를 구분한다", () => {
    const r = at("r1", "reference", { refs: [video, picture, picture] });
    const b = at("b", "reference", { y: 20, refs: [picture, video] });
    const list = at("l", "list", { listOrder: ["b", "r1"] });
    const items = cards({ r, m: model({}, "kling4_0"), t: text("@image1 @image3 <<<video2>>> @video1 @image2") }, [b, list]);
    const links = [link("b", "l"), link("r1", "l"), link("l", "kt1"), link("b", "t1"), ...EDGES.slice(1)];
    const got = resolve(items, links);
    expect(got.issues).toEqual([]);
    expect(got.setLinked).toBeUndefined();
    expect(got.prompt).toBe("【Image 2】 【Image 1】 【Video 1】 【Video 2】 【Image 3】");
    expect(resolve(items, links.filter(edge => edge.from !== "b" || edge.to !== "l")).issues).toContain("Text와 KT의 영상이 다름");
  });

  it("Happy Wan은 붙은 숫자를 떼고 첫 프레임과 없는 번호는 막는다", () => {
    expect(make("happy_wan", 12, 2, "@image12이 <<<video2>>>3 @image1 2").prompt).toBe("Image 12이 Video 2 3 Image 1 2");
    expect(make("seedance_2_5", 0, 1, "@video2").issues).toContain("@video2에 맞는 영상 없음");
    expect(resolve(cards({ m: model({}, "kling4_0"), kt: kt({ targetId: SHOT, imageRole: "first_frame" }) })).issues).toContain("@image1은 못 씀");
  });

  it("생성물 중복은 한 번만 세고 다른 출력은 같은 생성물이어도 막는다", () => {
    const gen = at("g", "generation", { genId: "out" });
    const other = { ...gen, id: "h" };
    const byId = new Map(cards({ t: text("@image2") }, [gen, other]).map(card => [card.id, card]));
    const links = [link("g", "kt1"), link("h", "kt1"), link("g", "t1"), link("h", "t1"), ...EDGES.slice(2)];
    const data = { out: { id: "out", assets: [picture, { ...picture, file_path: "/media/b.png" }] } } as never;
    const read = () => resolveKtInputs(kt(), byId, links, undefined, data);
    expect(read()).toMatchObject({ issues: [], prompt: "【Image 1】" });
    expect(read().media).toHaveLength(1);
    byId.set("h", { ...other, selected_output: { generation_id: "out", file_path: "/media/b.png" } });
    links.splice(1, 1);
    expect(read().issues).toContain("Text와 KT의 이미지가 다름");
  });

  it("한 장은 옛 지문이고 여러 파일은 순서·내용을 구분한다", () => {
    const one = resolve();
    expect(JSON.parse(ktFingerprint(one))[2]).toEqual([picture.file_path, null, "reference_image"]);
    const many = make("kling4_0", 1, 2);
    const key = (paths: string[], sha = "a") => ktFingerprint({ ...many, media: [picture, ...paths.map((file_path, i) => ({ ...video, file_path, content_sha: i ? sha : "" }))] });
    expect(new Set([key(["a", "b"]), key(["b", "a"]), key(["a", "b"], "b")]).size).toBe(3);
  });
});

describe("KT 카드 화면(이미지)", () => {
  let host: HTMLDivElement, root: Root;
  const fetchSpy = vi.fn();
  beforeEach(() => { vi.stubGlobal("fetch", fetchSpy); host = document.createElement("div"); document.body.append(host); root = createRoot(host); });
  afterEach(() => { act(() => root.unmount()); host.remove(); setHubFeatures([]); fetchSpy.mockReset(); vi.unstubAllGlobals(); });
  let picked: Record<string, unknown> = {};
  const draw = async (list: SceneCard[], edges = EDGES, open = true) => {
    const byId = new Map(list.map(card => [card.id, card]));
    await act(async () => { root.render(<KtCard card={byId.get("kt1")!} sceneId="image" cardsById={byId} edges={edges} laneDelta={() => 0} open={open} onConfig={(_, patch) => { picked = patch as never; }} />);
      await new Promise(done => setTimeout(done, 0)); });
  };
  const button = (name: string) => [...host.querySelectorAll("button")].find(item => item.textContent === name)!;
  const pick = (name: string) => host.querySelector<HTMLSelectElement>(`select[aria-label="${name}"]`)!;

  it("샷을 이름으로 고르고, 이미지 값만 보이고, 이미지 규격으로 보낸다", async () => {
    let answer: unknown = catalog();
    fetchSpy.mockImplementation((url: string) => Promise.resolve(url === "/api/app-windows/kt-catalog" ? new Response(JSON.stringify(answer)) : url === "/api/app-windows/kt-fill" ? new Response("{}") : new Response("png")));
    await draw(cards({ kt: kt({}), m: model({}) }));
    expect(fetchSpy).not.toHaveBeenCalled(); // 옛 허브에는 묻지 않는다
    act(() => root.unmount()); root = createRoot(host);
    setHubFeatures(["kt_options_v1"]);
    await draw(cards({ kt: kt({}), m: model({}) }), EDGES, false);
    expect(fetchSpy).not.toHaveBeenCalled(); // 설정을 열 때만 읽는다
    await draw(cards({ kt: kt({}), m: model({}) }));
    const choose = async (name: string) => { act(() => { pick(name).value = pick(name).options[1].value; pick(name).dispatchEvent(new Event("change", { bubbles: true })); }); await draw(cards({ kt: kt({}), m: model({}) })); };
    await choose("프로젝트"); await choose("시퀀스"); await choose("샷");
    expect(picked).toEqual({ targetId: SHOT });
    await draw(cards({ m: model({}) }));
    expect(pick("샷").selectedOptions[0].textContent).toBe("c_001");
    expect(pick("길이")).toBeNull();
    expect([...pick("해상도").options].map(item => item.value)).toEqual(["1K", "2K"]);
    expect([...pick("비율").options].map(item => item.value)).toEqual(["auto", "16:9", "1:1"]);
    act(() => { pick("비율").value = "1:1"; pick("비율").dispatchEvent(new Event("change", { bubbles: true })); });
    expect(picked).toEqual({ imageRatio: "1:1" });
    expect(host.textContent).toContain("이미지 1");
    expect(host.textContent).toContain("【Image 1】 이 사막에서");
    expect(button("KT 생성").disabled).toBe(true);
    await act(async () => { button("KT 입력").click(); await new Promise(done => setTimeout(done, 0)); });
    const sent = fetchSpy.mock.calls.filter(([url]) => url === "/api/app-windows/kt-fill");
    expect(sent).toHaveLength(1);
    expect(JSON.parse(sent[0][1].body.get("spec"))).toEqual({ kind: "image", url: SHOT, model: MODEL, ratio: "16:9", resolution: "1K", prompt: "【Image 1】 이 사막에서 모래를 뚫고 나오는 클로즈업샷.", format: "png", background: "auto", extras: {} });
    // 시간이 지나 다시 열면 새로 읽고, 못 읽으면 앞 목록을 쓴다
    answer = null;
    vi.setSystemTime(Date.now() + 31_000);
    fetchSpy.mockClear().mockImplementation(() => Promise.resolve(new Response("{}", { status: 502 })));
    await draw(cards({ m: model({}) }), EDGES, false);
    await draw(cards({ m: model({}) }));
    vi.useRealTimers();
    expect(fetchSpy.mock.calls.filter(([url]) => url === "/api/app-windows/kt-catalog")).toHaveLength(1);
    expect(pick("샷").selectedOptions[0].textContent).toBe("c_001");
    // 연결이 바뀌어 앞 목록이 없는데 못 읽으면 막되 고른 샷은 남는다
    await act(async () => { setConnectionKey("다른 연결"); await new Promise(done => setTimeout(done, 0)); });
    expect(host.textContent).toContain("KT 목록을 못 읽음");
    expect(host.textContent).toContain("프로젝트 3 · 시퀀스 3 · 샷 3");
    expect(button("KT 입력").disabled).toBe(true);
  });
});
