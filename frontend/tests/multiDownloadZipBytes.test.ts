// @vitest-environment node
// 여러 장 다운로드 ZIP(Jay 12-14 시안 v4) — 브라우저에서 압축 없이(STORE) 묶는 바이트 구조·이름 겹침·받기 실패 처리.
// node 환경 = 진짜 Blob(arrayBuffer) — jsdom 의 Blob 은 node fetch 가 준 Blob 을 부품으로 못 받는다.
import { beforeEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ saveToDownloadDir: vi.fn(), flashMsg: vi.fn() }));
vi.mock("../src/lib/assetBroadcast", () => ({ postAssetsUpdated: vi.fn() }));
vi.mock("../src/lib/downloadDir", () => ({ saveToDownloadDir: mocks.saveToDownloadDir }));
vi.mock("../src/lib/flash", () => ({ flashMsg: mocks.flashMsg }));

import { buildStoreZip, downloadZip, uniqueZipNames } from "../src/lib/download";
import { zipNameFor } from "../src/lib/useGenerationUtilityActions";
import type { Generation } from "../src/types";

// ZIP 가운데 목록을 읽어 [이름, 크기, crc, 내용] 으로 — 끝 기록(EOCD)에서 시작한다
async function readZip(blob: Blob) {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  const view = new DataView(bytes.buffer);
  const end = bytes.length - 22;
  expect(view.getUint32(end, true)).toBe(0x06054b50);
  const count = view.getUint16(end + 10, true);
  let at = view.getUint32(end + 16, true);
  const out: { name: string; size: number; crc: number; text: string; utf8: boolean }[] = [];
  for (let i = 0; i < count; i++) {
    expect(view.getUint32(at, true)).toBe(0x02014b50);
    const size = view.getUint32(at + 24, true);
    const nameLength = view.getUint16(at + 28, true);
    const local = view.getUint32(at + 42, true);
    const name = new TextDecoder().decode(bytes.subarray(at + 46, at + 46 + nameLength));
    expect(view.getUint32(local, true)).toBe(0x04034b50);
    const dataAt = local + 30 + view.getUint16(local + 26, true);
    out.push({ name, size, crc: view.getUint32(at + 16, true), utf8: (view.getUint16(at + 8, true) & 0x0800) !== 0,
      text: new TextDecoder().decode(bytes.subarray(dataAt, dataAt + size)) });
    at += 46 + nameLength;
  }
  return out;
}

beforeEach(() => {
  for (const mock of Object.values(mocks)) mock.mockReset();
  mocks.saveToDownloadDir.mockResolvedValue(true);
});

it("STORE ZIP — 한글 이름(UTF-8 표시)·크기·CRC32·내용이 그대로 들어간다", async () => {
  const zip = await buildStoreZip([
    { name: "제이102_share_001.png", blob: new Blob(["hello"]) },
    { name: "b.mp4", blob: new Blob(["world!"]) },
  ]);
  expect(zip.type).toBe("application/zip");
  expect(await readZip(zip)).toEqual([
    { name: "제이102_share_001.png", size: 5, crc: 0x3610a686, utf8: true, text: "hello" },
    { name: "b.mp4", size: 6, crc: expect.any(Number), utf8: true, text: "world!" },
  ]);
});

it("같은 이름은 _2, _3 — 대소문자만 다른 것도 겹침으로 본다", () => {
  expect(uniqueZipNames(["a.png", "a.png", "A.png", "b", "b"])).toEqual(["a.png", "a_2.png", "A_3.png", "b", "b_2"]);
});

it("ZIP 이름 = 모두 한 폴더면 그 폴더, 아니면 MVHub", () => {
  const gen = (folder_path: string | null) => ({ id: "g", folder_path }) as Generation;
  expect(zipNameFor([gen("e035/제이102"), gen("e035/제이102")], 2)).toBe("제이102_2개.zip");
  expect(zipNameFor([gen("e035/a"), gen("e035/b")], 2)).toBe("MVHub_2개.zip");
  expect(zipNameFor([gen(null)], 1)).toBe("MVHub_1개.zip");
});

it("downloadZip — 받은 것만 담고 못 받은 수를 돌려준다, 저장은 ZIP 한 파일", async () => {
  vi.stubGlobal("fetch", vi.fn(async (url: string) => (String(url).includes("bad")
    ? { ok: false } : { ok: true, headers: new Headers(), blob: async () => new Blob([String(url).includes("a.png") ? "A" : "B"]) })));
  const progress: string[] = [];
  const result = await downloadZip([
    { url: "/media/a.png", name: "x.png", genId: "g1" },
    { url: "/media/bad.png", name: "y.png", genId: "g2" },
    { url: "/media/c.png", name: "x.png", genId: "g3" },
  ], "제이102_3개.zip", (done, total) => progress.push(`${done}/${total}`));
  expect(result).toEqual({ ok: 2, failed: 1 });
  expect(progress).toEqual(["0/3", "1/3", "2/3", "3/3"]);
  expect(mocks.saveToDownloadDir).toHaveBeenCalledTimes(1);
  const [name, blob] = mocks.saveToDownloadDir.mock.calls[0] as [string, Blob];
  expect(name).toBe("제이102_3개.zip");
  expect((await readZip(blob)).map((entry) => [entry.name, entry.text])).toEqual([["x.png", "A"], ["x_2.png", "B"]]);
  vi.unstubAllGlobals();
});
