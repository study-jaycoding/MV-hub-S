// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ modelParams: vi.fn(), estimateCost: vi.fn() }));
vi.mock("../src/api", () => ({ api: mocks }));
vi.mock("../src/lib/modelCatalogCache", () => ({ fetchModelCatalog: async () => [] }));

let useModels: typeof import("../src/lib/useModels").useModels;
let allowedModels: typeof import("../src/lib/useModels").ALLOWED;
let hook: ReturnType<typeof useModels>;
const views: { root: Root; host: HTMLDivElement }[] = [];
let requests: { kind: string; model: string; resolve: (value: any) => void }[], active: number, maximum: number;
const policy = { allowed: new Set<string>(), ready: true, costEnabled: false };

async function mount() {
  function Picker() { hook = useModels(() => {}, policy); return null; }
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host); views.push({ root, host });
  await act(async () => root.render(createElement(Picker)));
}
async function complete(index: number) {
  const entry = requests[index];
  await act(async () => entry.resolve(entry.kind === "params"
    ? { job_set_type: entry.model, type: "image", saved_at: Date.now()/1000,
      params: [{ name:"seed", type:"integer", default:1, required:false }] }
    : { credits:2, saved_at:Date.now()/1000 }));
}
beforeEach(async () => {
  vi.resetModules(); vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  requests = []; active = maximum = 0;
  const pending = (kind: string, model: string) => {
    active++; maximum = Math.max(maximum,active);
    return new Promise(resolve => requests.push({ kind,model,resolve })).finally(() => { active--; });
  };
  mocks.modelParams.mockReset().mockImplementation(model => pending("params",model));
  mocks.estimateCost.mockReset().mockImplementation(model => pending("cost",model));
  ({ useModels, ALLOWED: allowedModels } = await import("../src/lib/useModels"));
});
afterEach(() => {
  for (const {root,host} of views.splice(0)) { act(() => root.unmount()); host.remove(); }
  vi.unstubAllGlobals();
});

it("자동 params·비용 예열은 여러 훅에서도 합쳐 동시 2건까지만 보낸다", async () => {
  await mount(); await mount();
  expect(requests.map(r => r.kind)).toEqual(["params","params"]);
  await complete(0);
  expect(requests.map(r => r.kind)).toEqual(["params","params","cost"]);
  await complete(1);
  expect(requests.map(r => r.kind)).toEqual(["params","params","cost","cost"]);
  await complete(2);
  expect(requests.at(-1)?.kind).toBe("params");
  expect(requests.at(-1)?.model).toBe(allowedModels.image[2]);
  expect(maximum).toBe(2);
});

it("아직 보내지 않은 예열은 inflight로 잡지 않아 고른 모델을 바로 조회한다", async () => {
  await mount();
  const picked = allowedModels.image[5];
  expect(mocks.modelParams).not.toHaveBeenCalledWith(picked);
  await act(async () => hook.setModel(picked));
  expect(mocks.modelParams).toHaveBeenCalledWith(picked);
  expect(requests).toHaveLength(3);
  expect(active).toBe(3); // 자동 2건에 사용자 조회 1건은 제한 밖이다.
  await complete(2);
  expect(hook.paramsModel).toBe(picked);
});
