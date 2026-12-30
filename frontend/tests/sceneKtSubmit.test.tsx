// @vitest-environment jsdom
// KT 생성 큐 등록(기본 꺼짐) — 기록 docs/status/캔버스_KT노드_v2_2026-12-23.md
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { KtCard } from "../src/components/scene/cards/KtCard";
import { setAccountScope } from "../src/lib/accountScope";
import { ktCompletedVersion, ktPendingCards, resumeKtAttempts, refreshKtAttempt, submitKt } from "../src/lib/ktApi";
import { setLang } from "../src/lib/i18n";
import { setHubFeatures } from "../src/lib/hubFeatures";
import { KT_BUSY_MS, ktFingerprint, ktRunOf, runKtSubmit, type KtAttempt, type KtInputs } from "../src/lib/sceneKt";
import type { SceneCard, SceneCardKind, SceneEdge } from "../src/lib/scenes";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const SHOT = "http://10.44.12.1:8080/projects/3/sequences/3/shots/3";
const ALL = ["kt_options_v1", "kt_submit_v1"];
const at = (id: string, kind: SceneCardKind, extra: Partial<SceneCard> = {}): SceneCard => ({ id, kind, x: 0, y: 0, ...extra });
const link = (from: string, to: string): SceneEdge => ({ id: from + ">" + to, from, to });
const EDGES = [link("r1", "kt1"), link("r1", "t1"), link("t1", "kt1"), link("m1", "kt1")];
const catalog = { shots: [{ url: SHOT, names: ["MV", "sq_001", "c_001"] }, { url: SHOT.replace("shots/3", "shots/4"), names: ["MV", "sq_001", "c_002"] }], models: [{ id: "gemini-nano-banana-3:i2i", blocked: false, ratios: ["16:9"], resolutions: ["1K"] },
  ...["dreamina-seedance-2-5-260628", "kling-v4"].map(id => ({ id, blocked: false, ratios: [], resolutions: [] }))] };

let host: HTMLDivElement, root: Root, scene = 0;
let submit: () => Promise<Response>, attempt: () => Response;
let picture = "png", pictures = 0, slow: Promise<void> | undefined;
const sent: FormData[] = [], asked: string[] = [];
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  sent.length = asked.length = 0;
  picture = "png"; pictures = 0; slow = undefined;
  submit = async () => new Response(JSON.stringify({ state: "accepted", id: "a-1", job_id: 10, existing: false }));
  attempt = () => new Response(JSON.stringify({ state: "accepted", id: "a-1" }));
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    if (url === "/api/app-windows/kt-catalog") return new Response(JSON.stringify(catalog));
    if (url === "/api/app-windows/kt-submit") { sent.push(init!.body as FormData); return submit(); }
    if (url.startsWith("/api/app-windows/kt-attempts/")) { asked.push(url); return attempt(); }
    if (url.startsWith("/api/app-windows/")) throw new Error("다른 요청: " + url);
    pictures++;
    await slow;
    return new Response(picture);
  }));
  setHubFeatures(ALL);
  scene++;
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); setHubFeatures([]); vi.useRealTimers(); vi.unstubAllGlobals(); });

const settle = () => act(async () => { for (let i = 0; i < 5; i++) await new Promise(done => setTimeout(done, 0)); });
const draw = async (model = "nano_banana_3", targetId = SHOT, pictured = true, withResult = false, setCfg?: SceneCard["setCfg"], refs?: SceneCard["refs"], view: { editable?: boolean; open?: boolean; shot?: string; lists?: number } = {}) => {
  const cards = [at("kt1", "kt", { w: 200, h: 154, ktCfg: { targetId }, ...(withResult && { genId: "old" }) }), at("r1", "reference", { refs: refs ?? [{ file_path: "/media/a.png", type: "image", name: "a" }] }),
    at("t1", "text", { text: model === "nano_banana_3" ? "@image1 노을" : "노을" }), at("m1", "model", { modelCfg: { model, modelName: model, params: {} } as never })];
  const edges = model === "nano_banana_3" ? [...EDGES] : EDGES.filter(edge => edge.to !== "t1" && (pictured || edge.from !== "r1"));
  if (setCfg) {
    cards.push(at("s", "set", { setCfg }));
    let source = "s";
    for (let i = 0; i < (view.lists ?? 0); i++) {
      cards.push(at("list" + i, "list"));
      edges.push(link(source, "list" + i));
      source = "list" + i;
    }
    edges.push(link(source, "kt1"));
  }
  act(() => root.render(<KtCard workspace={{ scope: "personal", id: null, name: null }} generations={withResult ? { old: { id: "old", generator: "kt", status: "done", prompt: "old", tags: [], assets: [{ file_path: "/media/old.png", type: "image" }], params: { shot_name: view.shot, extras: { stage: "draft" } } } as never } : undefined} card={cards[0]} sceneId={"submit" + scene} cardsById={new Map(cards.map(card => [card.id, card]))} edges={edges} laneDelta={() => 0} open={view.open ?? true} editable={view.editable} onConfig={() => {}} />));
  await settle();
};
const button = (name: string) => [...document.querySelectorAll("button")].find(item => item.textContent === name) as HTMLButtonElement;
const press = async (name: string) => { act(() => button(name).click()); await settle(); };
const request = async () => { await press("KT 생성"); await press("생성 요청"); };
const tick = async () => { act(() => { vi.advanceTimersByTime(5000); }); await settle(); };

const twoImages = ["/media/a.png", "/media/b.png"].map(file_path => ({ file_path, type: "image" as const }));

it("KT 입력 전과 생성 확인 창에서 공용 등록을 알리고 실패하면 남은 그림을 알린다", async () => {
  setHubFeatures([...ALL, "kt_media_v1", "kt_library_v1"]);
  submit = async () => Response.json({ state: "failed", note: "이미지 2 · KT 보관함 검수 실패" });
  await draw("seedance_2_5", SHOT, true, false, undefined, twoImages);
  const notice = "누르면 이미지 2장이 KT 공용 보관함에 올라가 남음 · KT 사용자에게 보일 수 있음";
  expect(host.querySelector(".scene-kt-pop")?.textContent).toContain(notice);
  await press("KT 생성");
  expect(document.querySelector(".scene-kt-summary")?.textContent).toContain(notice);
  try {
    act(() => setLang("en"));
    for (const place of [".scene-kt-pop", ".scene-kt-summary"]) {
      expect(document.querySelector(place)?.textContent).toContain("store 2 images in the shared KT Asset Library. Other KT users may see them.");
    }
  } finally { act(() => setLang("ko")); }
  await press("생성 요청");
  expect(sent[0].getAll("media")).toHaveLength(2);
  expect(host.textContent).toContain("이미지 2 · KT 보관함 검수 실패");
  expect(host.textContent).toContain("KT 보관함에 남은 그림이 있을 수 있음");
});

it("보관함에 올릴 그림이 너무 크면 몇 번째인지 알리고 보내지 않는다", async () => {
  setHubFeatures([...ALL, "kt_media_v1", "kt_library_v1"]);
  const previous = fetch, big = new Uint8Array(30 * 1024 * 1024 + 1);
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => url.includes("b.png") ? new Response(big) : previous(url, init)));
  await draw("seedance_2_5", SHOT, true, false, undefined, twoImages);
  await request();
  expect(host.textContent).toContain("이미지 2 · KT 보관함 이미지는 장당 최대 30MiB");
  expect(sent).toHaveLength(0);
});

it("확인 창에서 보관함 기능이나 그림 순서가 바뀌면 보내지 않는다", async () => {
  setHubFeatures([...ALL, "kt_media_v1", "kt_library_v1"]);
  await draw("seedance_2_5", SHOT, true, false, undefined, twoImages);
  await press("KT 생성");
  await draw("seedance_2_5", SHOT, true, false, undefined, [...twoImages].reverse());
  expect(button("생성 요청")).toBeUndefined();
  await press("KT 생성");
  act(() => setHubFeatures([...ALL, "kt_media_v1"]));
  expect(button("생성 요청")).toBeUndefined();
  expect(button("KT 입력").disabled).toBe(true);
  expect(sent).toHaveLength(0);
});

it("확인한 모든 파일만 보내고 영상 등록을 알린다", async () => {
  setHubFeatures([...ALL, "kt_media_v1", "kt_result_v1"]);
  const refs = [{ type: "video", file_path: "/media/1.mp4" }, { type: "image", file_path: "/media/2.png" }, { type: "video", file_path: "/media/3.mov" }];
  await draw("seedance_2_5", SHOT, true, false, undefined, refs);
  await press("KT 생성");
  const summary = document.querySelector(".scene-kt-summary")!;
  const notice = "영상은 KT 공용 보관함에 등록됨 · 같은 영상이 있으면 그것을 씀";
  expect(host.querySelector(".scene-kt-pop")?.textContent).toContain(notice);
  expect(summary.textContent).toContain(notice);
  expect(summary.textContent).toContain("영상 2");
  expect(summary.querySelectorAll("video")).toHaveLength(2);
  picture = "changed";
  await press("생성 요청");
  expect(pictures).toBe(3);
  expect(JSON.parse(sent[0].get("spec") as string).media).toEqual(["image", "video", "video"]);
  expect(JSON.parse(sent[0].get("context") as string).references).toMatchObject([
    { ...refs[1], role: "@Image1" }, { ...refs[0], role: "@Video1" }, { ...refs[2], role: "@Video2" },
  ]);
  expect(sent[0].getAll("media").map(file => (file as File).size)).toEqual([3, 3, 3]);
  expect(sent[0].has("image")).toBe(false);
});

it("영상과 함께 보내는 PC 이미지 한 장은 30MiB를 넘어도 되고 보관함은 660초 기다린다", async () => {
  setHubFeatures([...ALL, "kt_media_v1", "kt_library_v1"]);
  const previous = fetch, big = new Uint8Array(30 * 1024 * 1024 + 1);
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => url.includes("a.png") ? new Response(big) : previous(url, init)));
  submit = async () => Response.json({ state: "failed", note: "영상 1 · KT 보관함 원본을 읽지 못함 · my clip" });
  await draw("seedance_2_5", SHOT, true, false, undefined, [twoImages[0], { type: "video", file_path: "/media/1.mp4" }]);
  const timer = vi.spyOn(globalThis, "setTimeout");
  try {
    await request();
    expect(timer).toHaveBeenCalledWith(expect.any(Function), 660_000);
    expect((sent[0].get("media") as File).size).toBe(big.length);
    act(() => setLang("en"));
    expect(host.textContent).toContain("Video 1 · Cannot read the original file in the KT Asset Library · my clip");
  } finally { timer.mockRestore(); act(() => setLang("ko")); }
});

it.each([true, false])("50장 주소가 옛 허브의 접수를 막지 않는다 · 새 기능 %s", async modern => {
  setHubFeatures([...ALL, "kt_media_v1", "kt_result_v1", ...(modern ? ["kt_references_v1"] : [])]);
  const media = Array.from({ length: 50 }, (_, i) => ({ type: "image", file_path: "/media/" + "x".repeat(450) + i + ".png" }));
  const inputs = { issues: [], target: { id: "s", names: [] }, kind: "image", model: { id: "m" },
    media, extras: {}, ktIds: [], prompt: "sun" } as unknown as KtInputs;
  await submitKt(inputs, media.map(() => new Blob(["pic"])), undefined,
    { scene_id: "s", card_id: "c", workspace: { scope: "personal" } });
  const body = sent[0].get("context") as string;
  if (modern) expect(JSON.parse(body).references[49].role).toBe("@Image50");
  else {
    expect(body.length).toBeLessThan(20_000);
    expect(JSON.parse(body)).not.toHaveProperty("references");
  }
});

it("KT 원본을 저장한 경로와 시작·끝 순서를 보낸다", async () => {
  const path = "/api/app-windows/kt-results/" + "f".repeat(64);
  setHubFeatures([...ALL, "kt_media_v1", "kt_result_v1", "kt_frames_v1"]);
  const previous = fetch;
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    if (url === path + "/save") return Response.json({ file_path: "/media/saved.png" });
    return previous(url, init);
  }));
  const inputs = { issues: [], target: { id: "s", names: [] }, kind: "video", model: { id: "m" },
    media: [{ type: "image", file_path: path }, { type: "image", file_path: "/media/b.png" }],
    imageRole: "first_frame", extras: {}, ktIds: [], prompt: "sun" } as unknown as KtInputs;
  await submitKt(inputs, [new Blob(["png"]), new Blob(["end"])], undefined,
    { scene_id: "s", card_id: "c", workspace: { scope: "personal" } });
  expect(JSON.parse(sent[0].get("context") as string).references).toMatchObject([
    { file_path: "/media/saved.png", role: "@Start" }, { file_path: "/media/b.png", role: "@End" },
  ]);
});

it("두 번째 KT 파일 저장본이 같은 크기라도 내용이 다르면 보내지 않는다", async () => {
  const path = "/api/app-windows/kt-results/" + "d".repeat(64);
  setHubFeatures([...ALL, "kt_media_v1", "kt_result_v1"]);
  const previous = fetch;
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    if (url === path) return new Response("old");
    if (url === path + "/save") return Response.json({ file_path: "/media/saved.png" });
    if (url === "/media/saved.png") return new Response("new");
    return previous(url, init);
  }));
  await draw("nano_banana_3", SHOT, true, false, undefined, [{ type: "image", file_path: "/media/a.png" }, { type: "image", file_path: path }]);
  await request();
  expect(sent).toHaveLength(0);
  expect(host.textContent).toContain("확인한 파일이 바뀜");
});

it("허브가 켰을 때만 열린다", async () => {
  for (const some of ALL) { // 둘 가운데 하나만 아는 허브에는 보내지 않는다
    setHubFeatures([some]);
    await draw();
    expect(button("KT 생성").disabled).toBe(true);
  }
  setHubFeatures(ALL);
  await draw("seedance_2_5");
  expect(button("KT 생성").disabled).toBe(false);
  await draw();
  expect(button("KT 생성").disabled).toBe(false);
});

it("영상도 확인 창을 거쳐 보낸다. 이은 그림이 없으면 글만 보낸다", async () => {
  await draw("seedance_2_5");
  await request();
  expect(JSON.parse(sent[0].get("spec") as string)).toMatchObject({ model: "dreamina-seedance-2-5-260628", duration: 5, image_role: "reference_image" });
  expect((sent[0].get("image") as Blob).size).toBe(3);
  await draw("kling4_0", SHOT, false);
  await request();
  expect(JSON.parse(sent[1].get("spec") as string)).toMatchObject({ model: "kling-v4", prompt: "노을", ratio: "adaptive", resolution: "720p" });
  expect([sent[1].get("image"), sent.length, pictures]).toEqual([null, 2, 1]);
  expect(host.querySelector(".scene-kt-state.running b")?.textContent).toBe("생성 중");
  expect(host.querySelector(".running img.scene-kt-logo")).toBeTruthy();
});

it("확인 창에서 누른 뒤에만 한 번 보내고, 그 번호로만 따라가 완료를 보인다", async () => {
  await draw();
  await press("KT 생성");
  expect(document.body.textContent).toContain("KT 큐에 한 번만 등록합니다. 비용이 들 수 있습니다.");
  await press("취소");
  expect(sent).toHaveLength(0);
  await press("KT 생성");
  const go = button("생성 요청");
  act(() => { go.click(); go.click(); });
  await settle();
  expect(sent).toHaveLength(1);
  expect(JSON.parse(sent[0].get("spec") as string)).toMatchObject({ kind: "image", url: SHOT, prompt: "【Image 1】 노을" });
  expect(sent[0].get("again")).toBeNull();
  expect(host.querySelector(".scene-kt-state.running b")?.textContent).toBe("생성 중");
  expect(host.querySelector(".running img.scene-kt-logo")).toBeTruthy();
  expect(host.querySelector("a.scene-kt-open")?.getAttribute("href")).toBe(SHOT);
  await tick();
  expect(host.querySelector(".scene-kt-state.running b")?.textContent).toBe("생성 중");
  expect(host.querySelector(".running img.scene-kt-logo")).toBeTruthy();
  attempt = () => new Response("{}", { status: 502 }); // 못 읽으면 그대로 둔다
  await tick();
  expect(host.querySelector(".scene-kt-state.running b")?.textContent).toBe("생성 중");
  expect(host.querySelector(".running img.scene-kt-logo")).toBeTruthy();
  attempt = () => new Response(JSON.stringify({ state: "done", id: "a-1" }));
  await tick();
  expect(host.textContent).toContain("KT에서 완료");
  expect(new Set(asked)).toEqual(new Set(["/api/app-windows/kt-attempts/a-1"]));
  const count = asked.length;
  await tick();
  expect(asked).toHaveLength(count);
  // 같은 값을 다시 — 확인 창이 '한 번 더'라고 말하고, 앞 번호를 함께 보낸다
  await press("KT 생성");
  expect(document.body.textContent).toContain("한 번 더 등록합니다");
  await press("생성 요청");
  expect(sent[1].get("again")).toBe("a-1");
});

it.each<[string, () => Promise<Response>]>([
  ["답을 못 받음", () => Promise.reject(new TypeError("끊김"))],
  ["허브 오류", async () => new Response("{}", { status: 500 })],
  ["허브가 모른다고 함", async () => new Response(JSON.stringify({ state: "unknown", id: "a-1" }))],
])("접수를 모르면 잠근다 — %s", async (_name, answer) => {
  submit = answer;
  await draw();
  await request();
  expect(host.textContent).toContain("접수됐는지 모름");
  expect([button("KT 생성").disabled, button("KT 입력").disabled]).toEqual([true, true]);
  await tick();
  expect([sent.length, asked.length]).toEqual([1, 0]);
});

it("누르지 않았으면 까닭을 보이고 다시 할 수 있다. KT 에서 실패한 것은 다르게 적는다", async () => {
  submit = async () => new Response(JSON.stringify({ state: "failed", note: "KT 화면에 남은 값이 있음" }));
  await draw();
  await request();
  expect(host.textContent).toContain("KT 화면에 남은 값이 있음");
  submit = async () => new Response(JSON.stringify({ detail: "이 허브에서는 KT 생성 요청이 꺼져 있음" }), { status: 409 });
  await request();
  expect(host.textContent).toContain("꺼져 있음");
  submit = async () => new Response(JSON.stringify({ state: "failed", id: "a-1", existing: true }));
  await request();
  expect(host.textContent).toContain("KT에서 만들지 못함");
  expect(sent.map(form => form.get("again"))).toEqual([null, null, null]);
});

it("확인 창을 연 때의 그림을 보낸다 — 그사이 파일이 바뀌어도", async () => {
  await draw();
  await press("KT 생성");
  picture = "바뀐 그림";
  await press("생성 요청");
  const image = sent[0].get("image") as Blob;
  expect(image.size).toBe(3);
});

it("확인 창을 연 뒤 계정이 바뀌면 앞 계정의 그림을 보내지 않는다", async () => {
  await draw();
  await press("KT 생성");
  setAccountScope("other@test");
  await press("생성 요청");
  setAccountScope(null);
  expect(sent).toHaveLength(0);
});

it("늦게 읽힌 그림이 취소했거나 값이 바뀐 확인 창을 다시 열지 않는다", async () => {
  const hold = () => { let done!: () => void; slow = new Promise<void>(resolve => { done = resolve; }); return done; };
  const opened = () => !!button("생성 요청");
  await draw();
  let release = hold();
  await press("KT 생성");
  await press("KT 생성");
  expect([pictures, opened()]).toEqual([1, false]);
  release(); await settle();
  expect(opened()).toBe(true);
  await press("취소");
  await settle();
  expect(opened()).toBe(false);
  release = hold();
  await press("KT 생성");
  await draw("nano_banana_3", SHOT.replace("shots/3", "shots/4")); // 읽는 사이 샷이 바뀜
  await draw(); // 되돌려도 앞서 시작한 읽기는 버린다
  release(); await settle();
  expect([opened(), sent.length]).toEqual([false, 0]);
  await press("KT 생성");
  expect(opened()).toBe(true);
});

it("한 번 더가 실패해도 앞서 등록한 작업은 계속 따라간다", async () => {
  await draw();
  await request();
  submit = async () => new Response(JSON.stringify({ state: "failed", note: "KT 화면에 남은 값이 있음" }));
  await request();
  expect(sent[1].get("again")).toBe("a-1");
  expect(host.querySelector(".scene-kt-state.running b")?.textContent).toBe("생성 중");
  expect(host.querySelector(".running img.scene-kt-logo")).toBeTruthy();
  expect(host.textContent).toContain("KT 화면에 남은 값이 있음");
  attempt = () => new Response(JSON.stringify({ state: "done", id: "a-1" }));
  await tick();
  expect(host.textContent).toContain("KT에서 완료");
});

const OTHER = SHOT.replace("shots/3", "shots/4");
/** 첫 답을 붙잡아 둔다 — 돌려준 함수를 불러야 답이 간다 */
const hold = () => {
  let answer!: (response: Response) => void;
  submit = () => new Promise(done => { answer = done; });
  return (body: object) => answer(Response.json(body));
};

it.each([
  { state: "accepted", id: "a-1" }, { state: "failed", note: "안 됨" }, { state: "unknown", id: "a-1" },
])("앞 요청의 답을 기다렸다가 다음 요청을 보낸다 — $state", async first => {
  const answer = hold();
  await draw();
  await request();
  scene++; picture = "other"; // 다른 카드, 다른 그림
  await draw("nano_banana_3", OTHER);
  await request();
  expect(sent).toHaveLength(1);
  expect(host.textContent).toContain("차례 기다리는 중");
  expect([button("KT 생성").disabled, button("KT 입력").disabled]).toEqual([true, true]);
  submit = async () => Response.json({ state: "accepted", id: "a-2" });
  answer(first);
  await settle();
  expect(sent.map(form => JSON.parse(form.get("spec") as string).url)).toEqual([SHOT, OTHER]); // 앞 요청은 다시 보내지 않는다
  expect(sent.map(form => [(form.get("image") as Blob).size, form.get("again")])).toEqual([[3, null], [5, null]]);
  expect(host.querySelector(".scene-kt-state.running b")?.textContent).toBe("생성 중");
  expect(host.querySelector(".running img.scene-kt-logo")).toBeTruthy();
});

it("차례를 기다리는 사이 계정이 바뀌면 보내지 않는다", async () => {
  const answer = hold();
  await draw();
  await request();
  await draw("nano_banana_3", OTHER);
  await request();
  setAccountScope("other@test");
  answer({ state: "accepted", id: "a-1" });
  await settle();
  setAccountScope(null);
  expect(sent).toHaveLength(1);
});

it("다른 창이 KT 창을 쓰는 동안만 차례를 지키며 다시 묻고, 11분이 지나면 그만둔다", async () => {
  vi.useFakeTimers();
  const inputs = (prompt: string) => ({ issues: [], target: { id: "s" }, kind: "video", model: { id: "m" }, media: [], image: null, extras: {}, ktIds: [], prompt }) as unknown as KtInputs;
  const stateOf = (prompt: string) => ktRunOf("line", "a", ktFingerprint(inputs(prompt)));
  const busy: KtAttempt = { state: "failed", busy: true, note: "다른 KT 입력이 진행 중" };
  const first = vi.fn(async (): Promise<KtAttempt> => first.mock.calls.length === 1 ? busy : { state: "unknown", id: "u-1" });
  const second = vi.fn(async () => busy);
  void runKtSubmit("line", "a", inputs("하나"), first);
  void runKtSubmit("line", "a", inputs("둘"), second);
  await vi.advanceTimersByTimeAsync(KT_BUSY_MS - 1);
  expect([first.mock.calls.length, second.mock.calls.length, stateOf("하나")?.state]).toEqual([1, 0, "waiting"]);
  await vi.advanceTimersByTimeAsync(1);
  expect([first.mock.calls.length, second.mock.calls.length, stateOf("하나")?.state]).toEqual([2, 1, "unknown"]);
  await vi.advanceTimersByTimeAsync(700_000);
  expect(stateOf("둘")).toMatchObject({ state: "failed", note: busy.note });
  expect([first.mock.calls.length, second.mock.calls.length]).toEqual([2, 133]); // 0초부터 660초까지 5초마다
  const slept = vi.fn(async () => busy);
  void runKtSubmit("line", "a", inputs("셋"), slept);
  await vi.advanceTimersByTimeAsync(1);
  vi.setSystemTime(Date.now() + 700_000); // 기다리는 사이 PC 가 잠들었다 깼다
  await vi.advanceTimersByTimeAsync(KT_BUSY_MS);
  expect([slept.mock.calls.length, stateOf("셋")?.state]).toEqual([1, "failed"]);
  await expect(submitKt(inputs("넷"), undefined, undefined, undefined, Date.now() - 1)).rejects.toThrow("진행 중");
  expect(sent).toHaveLength(0);
});

it("F8 shows the previous result under the failure reason", async () => {
  setHubFeatures([...ALL, "kt_result_v1"]);
  submit = async () => Response.json({ state: "failed", note: "확인용 실패" });
  await draw("nano_banana_3", SHOT, true, true);
  await request();
  expect(host.textContent).toContain("확인용 실패");
  expect(host.querySelector('.linb-node img')).toBeTruthy();
});

it("F8 keeps a retry failure readable after the previous attempt finished", async () => {
  setHubFeatures([...ALL, "kt_result_v1"]);
  await draw("nano_banana_3", SHOT, true, true);
  await request();
  attempt = () => Response.json({ id: "a-1", state: "done", gen_ids: ["old"] });
  await tick();
  submit = async () => Response.json({ state: "failed", note: "재요청 실패 이유" });
  await request();
  expect(host.querySelector('.linb-node img')).toBeTruthy();
  expect(host.textContent).toContain("재요청 실패 이유");
});


it.each([0, 1, 2])("SET과 List %i개를 거친 KT 입력·생성 주소와 연결 해제", async lists => {
  setHubFeatures([...ALL, "kt_result_v1", "kt_set_v1"]);
  const linked = () => draw("kling4_0", SHOT, false, false, { ktShot: { url: OTHER, names: ["P", "S", "C"] } }, undefined, { lists });
  await linked();
  await press("KT 입력");
  await draw("kling4_0", SHOT, false);
  await press("KT 입력");
  const fills = vi.mocked(fetch).mock.calls.filter(([path]) => String(path).endsWith("kt-fill"));
  expect(fills.map(([, init]) => JSON.parse(String((init?.body as FormData).get("spec"))).url)).toEqual([OTHER, SHOT]);
  await linked();
  await request();
  expect(JSON.parse(String(sent[0].get("spec"))).url).toBe(OTHER);
});

it("SET 샷 변경은 확인을 닫고, 잘못된 주소와 없는 샷은 입력과 생성을 모두 막는다", async () => {
  setHubFeatures([...ALL, "kt_result_v1", "kt_set_v1"]);
  const show = (url: string) => draw("kling4_0", SHOT, false, false, { ktShot: { url, names: ["P", "S", "C"] } });
  for (const url of ["bad", SHOT + "4"]) {
    await show(url);
    expect(button("KT 입력").disabled).toBe(true);
    expect(button("KT 생성").disabled).toBe(true);
    await press("KT 입력");
    await press("KT 생성");
    expect(sent).toHaveLength(0);
    expect(vi.mocked(fetch).mock.calls.some(([path]) => String(path).endsWith("kt-fill"))).toBe(false);
  }
  await show(SHOT);
  await press("KT 생성");
  expect(button("생성 요청")).toBeDefined();
  await show(OTHER);
  expect(button("생성 요청")).toBeUndefined();
  expect(host.querySelectorAll(".scene-kt-dot.set").length).toBeGreaterThanOrEqual(3);
  await request();
  await show(SHOT);
  expect(JSON.parse(String(sent[0].get("spec"))).url).toBe(OTHER);
  expect(JSON.parse(String(sent[0].get("context"))).shot_name).toBe("c_002");
});

it("SET 변경은 확인 창만 닫고 재등록 경고는 유지한다", async () => {
  const show = (path: string) => draw("kling4_0", SHOT, false, false, { folder: { projectId: "p", projectName: "RnD", path }, tagsText: "sky, sky" });
  await show("cut1");
  expect(host.textContent).toContain("업데이트");
  expect(button("KT 입력").disabled).toBe(false);
  expect(button("KT 생성").disabled).toBe(true);
  act(() => setHubFeatures([...ALL, "kt_result_v1", "kt_set_v1"]));
  expect(host.querySelector(".scene-port.in.lane-set")?.getAttribute("title")).toBe("SET 입력");
  await press("KT 생성");
  expect(document.querySelector(".scene-kt-summary")?.textContent).toContain("RnD/cut1 #sky");
  await show("cut2");
  expect(button("생성 요청")).toBeUndefined();
  await request();
  expect(JSON.parse(String(sent[0].get("context"))).destination).toEqual({ project_id: "p", folder_path: "cut2", tags: ["sky"] });
  expect(JSON.parse(String(sent[0].get("spec"))).destination).toBeUndefined();
  await show("cut3");
  await press("KT 생성");
  expect(document.body.textContent).toContain("이미 등록한 값");
});

it("어셋 SET은 생성만 막고 빈 SET은 위치를 보내지 않는다", async () => {
  setHubFeatures([...ALL, "kt_result_v1", "kt_set_v1"]);
  await draw("kling4_0", SHOT, false, false, { folder: { kind: "asset", project: "p", path: "files" } });
  expect(host.textContent).toContain("어셋 폴더");
  expect(button("KT 입력").disabled).toBe(false);
  expect(button("KT 생성").disabled).toBe(true);
  await draw("kling4_0", SHOT, false, false, {});
  await request();
  expect(JSON.parse(String(sent[0].get("context")))).not.toHaveProperty("destination");
  try {
    act(() => setLang("en"));
    expect(host.textContent).toContain("Save to");
    expect(host.querySelector(".lane-set")?.getAttribute("title")).toBe("SET input");
  } finally { act(() => setLang("ko")); }
});


it("완료 뒤 담기 실패는 결과 그림과 함께 보인다", async () => {
  setHubFeatures([...ALL, "kt_result_v1", "kt_set_v1"]);
  await draw("kling4_0", SHOT, false, true, { folder: { projectId: "p", path: "cut" } });
  await request();
  attempt = () => Response.json({ state: "done", id: "a-1", gen_ids: ["old", "other"], assignments: { old: "denied", other: "pending" } });
  await tick();
  expect(host.textContent).toContain("담기 실패 · 프로젝트 권한 없음");
  expect(host.textContent).not.toContain("담기 대기"); // 다른 결과의 상태는 섞지 않는다
  expect(host.querySelector('.linb-node img')).toBeTruthy();
  expect(host.querySelector(".scene-kt-state.failed")).toBeNull();
});


it.each([true, false])("앞 요청 안내는 생성 응답의 existing만 따른다 (%s)", async existing => {
  setHubFeatures([...ALL, "kt_result_v1", "kt_set_v1"]);
  await draw("kling4_0", SHOT, false, true, { folder: { projectId: "p", path: "new" } });
  submit = async () => Response.json({ id: "a-1", state: "accepted", existing });
  await request();
  expect(host.textContent?.includes("앞 요청을 이어 봄")).toBe(existing);
  attempt = () => Response.json({ state: "done", id: "a-1", existing: true, gen_ids: ["old"] });
  await tick();
  expect(host.textContent?.includes("저장 위치는 그때 것")).toBe(existing);
  try {
    act(() => setLang("en"));
    expect(host.textContent?.includes("Original destination")).toBe(existing);
  } finally { act(() => setLang("ko")); }
});

it("이미 끝난 앞 요청은 결과를 다시 조회한 뒤에도 원래 위치를 알린다", async () => {
  setHubFeatures([...ALL, "kt_result_v1", "kt_set_v1"]);
  await draw("kling4_0", SHOT, false, true, { folder: { projectId: "p", path: "new" } });
  submit = async () => Response.json({ id: "a-1", state: "done", existing: true });
  attempt = () => Response.json({ id: "a-1", state: "done", gen_ids: ["old"] });
  await request();
  expect(asked).toHaveLength(1);
  expect(host.querySelector(".scene-kt-notice")?.textContent).toContain("저장 위치는 그때 것");
});

it("재시작 목록은 앞 요청 안내 없이 파일 오류만 보인다", async () => {
  setHubFeatures([...ALL, "kt_result_v1", "kt_set_v1"]);
  await draw("kling4_0", SHOT, false, true);
  vi.stubGlobal("fetch", async () => Response.json([{ scene_id: "submit" + scene, card_id: "kt1",
    id: "a-1", state: "done", existing: true, gen_ids: ["old"], assignments: { old: "file" } }]));
  await act(async () => { await resumeKtAttempts(); });
  expect(host.textContent).not.toContain("앞 요청을 이어 봄");
  expect(host.textContent).toContain("담기 실패 · 파일 형식이나 크기 확인");
});

it("이전 허브의 SET 문제는 그림을 가리지 않고 한 줄로 알린다", async () => {
  setHubFeatures([...ALL, "kt_result_v1"]);
  await draw("kling4_0", SHOT, false, true, { folder: { projectId: "p", path: "cut" } });
  expect(host.querySelector('.linb-node img')).toBeTruthy();
  expect(host.querySelector(".scene-kt-issues")).toBeNull();
  expect(host.querySelector(".scene-kt-notice")?.textContent).toContain("업데이트");
  expect(button("KT 생성").disabled).toBe(true);
  expect(button("KT 입력").disabled).toBe(false);
});

it("KT 결과의 재생성은 확인만 열고 접수 뒤 앞 결과를 가린다", async () => {
  setHubFeatures([...ALL, "kt_result_v1"]);
  await draw("nano_banana_3", SHOT, true, true, undefined, undefined, { open: false });
  expect(host.querySelector(".scene-kt-below")).toBeNull();
  expect(host.querySelector(".linb-node")?.textContent).toContain("@");
  await press("↻");
  expect(button("생성 요청")).toBeTruthy();
  expect(sent).toHaveLength(0);
  await press("생성 요청");
  expect(sent).toHaveLength(1);
  expect(host.querySelector(".running a")?.getAttribute("href")).toBe(SHOT);
  expect(host.querySelector(".linb-node")).toBeNull();
});

it("접수 상태를 확인한 복원 요청만 캔버스와 내 작업에 보인다", async () => {
  setHubFeatures([...ALL, "kt_result_v1"]);
  await draw();
  const item = { scene_id: "submit" + scene, card_id: "kt1", id: "resumed", state: "accepted" };
  const replies = [item, { ...item, state: "done", gen_ids: ["new"] }];
  vi.stubGlobal("fetch", async (url: string) => {
    if (url.includes("kt-catalog")) return Response.json(catalog);
    if (url.endsWith("/resumed")) return Response.json(replies.shift());
    return Response.json([{ ...item, unasked: true }]);
  });
  await act(async () => { await resumeKtAttempts(); });
  expect(host.querySelector(".running")).toBeNull();
  await act(async () => { await refreshKtAttempt(item.scene_id, item.card_id, item.id); });
  expect(ktPendingCards().map(item => item.id)).toContain("resumed");
  expect(host.querySelector(".running b")?.textContent).toBe("생성 중");
  act(() => root.render(null));
  expect(ktPendingCards().filter(c => c.id === item.id)).toEqual([{ id: item.id, label: "생성 중" }]);
  const revision = ktCompletedVersion();
  await refreshKtAttempt(item.scene_id, item.card_id, item.id);
  expect(ktCompletedVersion()).toBe(revision + 1);
  expect(ktPendingCards().some(c => c.id === item.id)).toBe(false);
});

it("저장 위치가 막히면 결과의 재생성도 확인 창을 열지 않는다", async () => {
  setHubFeatures([...ALL, "kt_result_v1"]);
  await draw("kling4_0", SHOT, false, true, { folder: { projectId: "p", path: "cut" } });
  expect(button("KT 생성").disabled).toBe(true);
  await press("↻");
  expect(button("생성 요청")).toBeUndefined();
  expect(sent).toHaveLength(0);
});

it("생성만 차례와 접수를 표시하고 계정과 완료 상태를 따른다", async () => {
  const { runKtFill } = await import("../src/lib/sceneKt");
  const inputs = { issues: [], target: { id: "s" }, kind: "video", model: { id: "m" }, media: [], image: null, extras: {}, ktIds: [], prompt: "pending" } as unknown as KtInputs;
  let finish!: (attempt: KtAttempt) => void;
  const first = runKtSubmit("grid", "first", inputs, () => new Promise(resolve => { finish = resolve; }));
  const second = runKtSubmit("grid", "second", inputs, async () => ({ state: "failed" }));
  await settle();
  expect(ktPendingCards().map(c => c.label)).toEqual(expect.arrayContaining(["접수 중", "차례 기다리는 중"]));
  finish({ id: "grid-id", state: "accepted" });
  await Promise.all([first, second]);
  expect(ktPendingCards().filter(c => c.id === "grid-id")).toEqual([{ id: "grid-id", label: "생성 중" }]);
  await runKtFill("grid", "input", inputs, async () => {
    expect(ktPendingCards().some(c => c.label === "접수 중")).toBe(false);
  });
  setAccountScope("another");
  expect(ktPendingCards()).toEqual([]);
  setAccountScope(null);
  expect(ktPendingCards().some(c => c.id === "grid-id")).toBe(true);
});

it("읽기 전용에는 재생성이 없고 Draft 링크는 결과 샷 이름이 맞아야 열린다", async () => {
  setHubFeatures([...ALL, "kt_result_v1"]);
  const show = (shot: string, editable = true) => draw("nano_banana_3", SHOT, true, true, undefined, undefined, { shot, editable });
  const link = () => host.querySelector(".scene-kt-below a");
  await show(catalog.shots[1].names[2]);
  expect(link()).toBeNull();
  await show(catalog.shots[0].names[2]);
  expect(link()?.getAttribute("href")).toBe(SHOT);
  expect(link()?.getAttribute("target")).toBe("_blank");
  await show(catalog.shots[0].names[2], false);
  expect(host.querySelector(".linb-node")).toBeTruthy();
  expect(host.querySelector(".linb-ov-bot")).toBeNull();
  expect(host.querySelector(".scene-kt-below")).toBeNull();
});

it("고르지 않은 카드의 ↻ 는 올린 동안 KT 목록을 읽은 뒤에만 확인 창을 연다", async () => {
  setHubFeatures([...ALL, "kt_result_v1"]);
  setAccountScope("hover-" + scene); // 앞 시험이 읽어 둔 목록을 비운다
  await draw("nano_banana_3", SHOT, true, true, undefined, undefined, { open: false });
  await press("↻");
  expect(button("생성 요청")).toBeUndefined();
  act(() => { host.querySelector(".scene-kt-face")!.dispatchEvent(new MouseEvent("mouseover", { bubbles: true })); });
  await settle();
  await press("↻");
  expect(button("생성 요청")).toBeTruthy();
  expect(sent).toHaveLength(0);
  setAccountScope(null);
});