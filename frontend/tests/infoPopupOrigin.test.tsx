// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Generation } from "../src/types";
import { api } from "../src/api";
import { getAccountNamespace } from "../src/lib/accountScope";
import { EXPECT_ACCOUNT_HEADER } from "../src/lib/hubFeatures";
import { setLang } from "../src/lib/i18n";
import { InfoPopup } from "../src/components/InfoPopup";

let root: ReturnType<typeof createRoot>;
let host: HTMLDivElement;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  vi.spyOn(api, "generationMetrics").mockRejectedValue(new Error("no metrics"));
  vi.spyOn(api, "estimateCost").mockRejectedValue(new Error("no estimate"));
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  setLang("ko");
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function show(fields: Partial<Generation>) {
  const gen = { id: "one", status: "done", model: "test", params: {}, tags: [], assets: [], references: [],
    prompt: "", created_at: "2026-12-30", ...fields } as Generation;
  await act(async () => {
    root.render(<InfoPopup target={{ kind: "generation", gen, x: 10, y: 10 }} onClose={vi.fn()} onPreview={vi.fn()} />);
  });
}

it("keeps uploaded files free of generation rows", async () => {
  const node = { name: "upload.png", type: "image", path: "upload.png" } as const;
  await act(async () => {
    root.render(<InfoPopup target={{ kind: "file", node, project: "test", x: 10, y: 10 }} onClose={vi.fn()} onPreview={vi.fn()} />);
  });
  expect(host.textContent).toContain("파일 정보");
  expect(host.textContent).not.toContain("만든 곳");
  expect(host.textContent).not.toContain("생성 시간");
});

it.each([
  [{ job_id: "hf" }, "Higgsfield"],
  [{ status: "pending" }, "Higgsfield"],
  [{ status: "running" }, "Higgsfield"],
  [{ model: "comfy" }, "Comfy"],
  [{}, null],
] as const)("shows origin for %j", async (fields, label) => {
  await show(fields);
  const row = host.querySelector(".info-row")!;
  expect(row.textContent).toContain("만든 곳");
  if (label) {
    expect(row.querySelector("img")?.alt).toBe(label);
    expect(row.querySelector("img")?.title).toBe(label);
  } else expect(row.textContent).toContain("확인 못 함");
});

it("shows KT ratio and only the current card's elapsed time", async () => {
  vi.spyOn(api, "ktGenerationReferences").mockRejectedValue(new Error("offline"));
  const kt = { model: "kt:test", params: { ratio: "3:2", aspect_ratio: "1:1" } };
  let finish!: (answer: { elapsed_seconds: number }) => void;
  const read = vi.spyOn(api, "ktGenerationInfo")
    .mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }))
    .mockResolvedValueOnce({ elapsed_seconds: 72 })
    .mockRejectedValueOnce(new Error("offline"))
    .mockResolvedValueOnce({ elapsed_seconds: 0 });
  await show(kt);
  expect(host.querySelector(".info-origin")?.getAttribute("alt")).toBe("KT");
  expect(host.textContent).toContain("3:2");
  expect(host.textContent).toContain("생성 시간확인 중");
  await show({ ...kt, id: "two" });
  await act(async () => finish({ elapsed_seconds: 123 }));
  expect(host.textContent).toContain("생성 시간1m12s");
  await show({ ...kt, id: "three" });
  expect(host.textContent).toContain("생성 시간확인 못 함");
  await show({ ...kt, id: "four" });
  expect(host.textContent).toContain("생성 시간0s");
  expect(read).toHaveBeenCalledTimes(4);
  expect(api.estimateCost).not.toHaveBeenCalled();
});

it("fills KT sources, ignores a late reply and translates missing slots and frames", async () => {
  const kt = { model: "kt:test", params: { ratio: "3:2" } };
  const ref = { id: "r", type: "image", file_path: "/media/input.png", role: "@Start" } as Generation["references"][number];
  vi.spyOn(api, "ktGenerationInfo").mockResolvedValue({ elapsed_seconds: 3 });
  type Reply = Awaited<ReturnType<typeof api.ktGenerationReferences>>;
  let resolve!: (value: Reply) => void;
  const read = vi.spyOn(api, "ktGenerationReferences")
    .mockImplementationOnce(() => new Promise(done => { resolve = done; }))
    .mockResolvedValueOnce({ state: "ok", references: [ref], missing_roles: ["@End"] })
    .mockRejectedValueOnce(new Error("offline"))
    .mockResolvedValueOnce({ state: "none", references: [], missing_roles: [] });
  await show(kt);
  expect(host.textContent).toContain("사용된 소스 확인 중");
  expect(host.textContent).toContain("생성 시간3s");
  await act(async () => setLang("en"));
  expect(host.textContent).toContain("Sources used Checking");
  await show({ ...kt, id: "two" });
  await act(async () => resolve({ state: "none", references: [], missing_roles: [] }));
  for (const word of ["Source", "Aspect ratio", "Generation time", "Sources used (2)", "Start", "End", "Missing in KT"])
    expect(host.textContent).toContain(word);
  expect(host.querySelectorAll("button.info-source")).toHaveLength(1);
  expect(host.querySelector("button.info-source img")?.getAttribute("src")).toContain("input.png");
  await show({ ...kt, id: "three" });
  expect(host.textContent).toContain("Unverified");
  await show({ ...kt, id: "four" });
  expect(host.querySelector(".info-sources")).toBeNull();
  vi.mocked(api.ktGenerationInfo).mockResolvedValueOnce({ elapsed_seconds: 3, missing_roles: ["@Image2"] });
  await show({ ...kt, id: "five", references: [ref] });
  expect(host.textContent).toContain("Missing in KT");
  expect(host.querySelector(".info-source-role")?.textContent).toBe("Start");
  for (const model of ["comfy", "test"]) {
    await show({ model, references: [ref] });
    expect(host.querySelector(".info-source-role")?.textContent).toBe("@Start");
  }
  expect(read).toHaveBeenCalledTimes(4);
});

it("includes the current account on a local KT info request", async () => {
  const send = vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json({ elapsed_seconds: 5 }));
  await api.ktGenerationInfo("one");
  expect(send).toHaveBeenCalledWith("/api/app-windows/kt-generations/one/info", expect.objectContaining({
    method: "POST", headers: expect.objectContaining({ [EXPECT_ACCOUNT_HEADER]: getAccountNamespace() }),
  }));
});
