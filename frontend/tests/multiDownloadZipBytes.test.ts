// @vitest-environment node
// 여러 장 다운로드 ZIP(Jay 12-14 시안 v4) — 브라우저에서 압축 없이(STORE) 묶는 바이트 구조·이름 겹침·받기 실패 처리.
// node 환경 = 진짜 Blob(arrayBuffer) — jsdom 의 Blob 은 node fetch 가 준 Blob 을 부품으로 못 받는다.
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => {
  class Changed extends Error {}
  return { saveToDownloadDir: vi.fn(), flashMsg: vi.fn(), current: { value: true }, Changed };
});
vi.mock("../src/app/operationContext", () => ({
  captureOperationContext: () => ({}),
  isOperationContextCurrent: () => mocks.current.value,
  // old = 부르는 쪽이 이름을 묻기 전에 잡아 둔 문맥이 이미 낡았다
  assertOperationContextCurrent: (context: { old?: boolean }) => { if (!mocks.current.value || context.old) throw new mocks.Changed(); },
  OperationContextChangedError: mocks.Changed,
}));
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
  expect(at + view.getUint32(end + 12, true)).toBe(end);
  const out: { name: string; size: number; crc: number; text: string; utf8: boolean }[] = [];
  for (let i = 0; i < count; i++) {
    expect(view.getUint32(at, true)).toBe(0x02014b50);
    const size = view.getUint32(at + 24, true);
    const nameLength = view.getUint16(at + 28, true);
    const local = view.getUint32(at + 42, true);
    const name = new TextDecoder().decode(bytes.subarray(at + 46, at + 46 + nameLength));
    expect(view.getUint32(local, true)).toBe(0x04034b50);
    expect(view.getUint32(local + 14, true)).toBe(view.getUint32(at + 16, true));
    expect(view.getUint32(local + 18, true)).toBe(size);
    const dataAt = local + 30 + view.getUint16(local + 26, true);
    out.push({ name, size, crc: view.getUint32(at + 16, true), utf8: (view.getUint16(at + 8, true) & 0x0800) !== 0,
      text: new TextDecoder().decode(bytes.subarray(dataAt, dataAt + size)) });
    at += 46 + nameLength;
  }
  expect(at).toBe(end);
  return out;
}

beforeEach(() => {
  mocks.saveToDownloadDir.mockReset();
  mocks.flashMsg.mockReset();
  mocks.current.value = true;
  mocks.saveToDownloadDir.mockResolvedValue(true);
});
afterEach(() => vi.unstubAllGlobals());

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
  expect(result).toEqual({ ok: 2, failed: 1, parts: 1, oversized: 0 });
  expect(progress).toEqual(["0/3", "1/3", "2/3", "3/3"]);
  expect(mocks.saveToDownloadDir).toHaveBeenCalledTimes(1);
  const [name, blob] = mocks.saveToDownloadDir.mock.calls[0] as [string, Blob];
  expect(name).toBe("제이102_3개.zip");
  expect((await readZip(blob)).map((entry) => [entry.name, entry.text])).toEqual([["x.png", "A"], ["x_2.png", "B"]]);
});

// 머리말·목록·UTF-8 이름까지 합친 크기로 나눈다. 안내는 부르는 쪽이 한 번만 한다.
const okFetch = (blob: () => Blob) => vi.fn(async () => ({ ok: true, headers: new Headers(), blob: async () => blob() }));
const three = [{ url: "/media/a.png", name: "a.png" }, { url: "/media/b.png", name: "b.png" }, { url: "/media/c.png", name: "c.png" }];

it("downloadZip — 65535개까지 첫 ZIP, 65536번째는 다음 ZIP", async () => {
  const empty = new Blob();
  vi.stubGlobal("fetch", async () => ({ ok: true, blob: async () => empty }));
  const items = Array.from({ length: 65536 }, (_, i) => ({ url: "/x", name: String(i) }));
  expect(await downloadZip(items, "z.zip")).toEqual({ ok: 65536, failed: 0, parts: 2, oversized: 0 });
  const [first, second] = mocks.saveToDownloadDir.mock.calls;
  expect([first[0], second[0]]).toEqual(["z_1.zip", "z_2.zip"]);
  const end = new DataView(await first[1].slice(-22).arrayBuffer());
  expect(end.getUint16(10, true)).toBe(65535);
  expect(await readZip(second[1])).toMatchObject([{ name: "65535" }]);
}, 30000);

it.each([0, -1])("downloadZip — 중복 이름 _2까지 정확히 맞거나 1바이트 넘을 때 조각마다 독립 ZIP (차이 %i)", async delta => {
  const contents = ["A", "B", "C", "D", "E"];
  vi.stubGlobal("fetch", okFetch(() => new Blob([contents.shift()!])));
  const items = ["가", "가", "c", "d", "e"].map(name => ({ url: "/x", name }));
  const limit = 22 + (76 + 3 * 2 + 1) + (76 + 5 * 2 + 1) + delta;
  expect(await downloadZip(items, "z.zip", undefined, undefined, undefined, limit))
    .toEqual({ ok: 5, failed: 0, parts: 3, oversized: 0 });
  const saves = mocks.saveToDownloadDir.mock.calls;
  expect(saves.map(([name]) => name)).toEqual(["z_1.zip", "z_2.zip", "z_3.zip"]);
  const entries = await Promise.all(saves.map(async ([, blob]) => {
    expect(blob.size).toBeLessThanOrEqual(limit);
    return (await readZip(blob)).map(file => [file.name, file.text]);
  }));
  expect(entries).toEqual(delta === 0
    ? [[["가", "A"], ["가_2", "B"]], [["c", "C"], ["d", "D"]], [["e", "E"]]]
    : [[["가", "A"]], [["가_2", "B"], ["c", "C"]], [["d", "D"], ["e", "E"]]]);
  expect(mocks.flashMsg).not.toHaveBeenCalled();
});

it("downloadZip — 혼자 큰 파일은 실패로 한 번만 보고하고 앞뒤 파일은 원래 이름의 ZIP 하나에 담는다", async () => {
  const blobs = [new Blob(["A"]), new Blob(["x".repeat(100)]), new Blob(["C"])];
  vi.stubGlobal("fetch", okFetch(() => blobs.shift()!));
  const onOutcome = vi.fn();
  const scope = { context: {} as never, assertCurrent: vi.fn(), onOutcome };
  const items = three.map(item => ({ ...item, genId: item.name }));
  expect(await downloadZip(items, "z.zip", undefined, scope.context, scope, 196))
    .toEqual({ ok: 2, failed: 1, parts: 1, oversized: 1 });
  expect(onOutcome.mock.calls).toEqual([["b.png", "failed"], ["a.png", "saved"], ["c.png", "saved"]]);
  expect(mocks.saveToDownloadDir).toHaveBeenCalledOnce();
  const [name, zip] = mocks.saveToDownloadDir.mock.calls[0];
  expect(name).toBe("z.zip");
  expect(await readZip(zip)).toMatchObject([{ text: "A" }, { text: "C" }]);
});

it("downloadZip — 큰 파일을 뺀 뒤 같은 이름의 파일이 한도에 딱 맞으면 번호 없이 담는다", async () => {
  const blobs = [new Blob(["XX"]), new Blob(["Y"])];
  vi.stubGlobal("fetch", okFetch(() => blobs.shift()!));
  const items = [{ url: "/big", name: "x" }, { url: "/small", name: "x" }];
  expect(await downloadZip(items, "z.zip", undefined, undefined, undefined, 101))
    .toEqual({ ok: 1, failed: 1, parts: 1, oversized: 1 });
  expect(await readZip(mocks.saveToDownloadDir.mock.calls[0][1])).toMatchObject([{ name: "x", text: "Y" }]);
});

it("downloadZip — 2 GiB 미만이라도 헤더를 더해 한도를 1바이트 넘으면 빈 ZIP을 만들지 않는다", async () => {
  const size = 0x7fffffff - 22 - 76 - 2 * "x.png".length + 1;
  vi.stubGlobal("fetch", okFetch(() => ({ size }) as Blob));
  expect(await downloadZip([{ url: "/media/x.png", name: "x.png" }], "z.zip")).toEqual({ ok: 0, failed: 1, parts: 0, oversized: 1 });
  expect(mocks.saveToDownloadDir).not.toHaveBeenCalled();
});

it("downloadZip — 받는 사이 계정·서버가 바뀌면 다음 파일을 받지 않고 저장하지 않는다", async () => {
  const fetchMock = okFetch(() => new Blob(["A"]));
  vi.stubGlobal("fetch", fetchMock);
  fetchMock.mockImplementationOnce(async () => { mocks.current.value = false; return { ok: true, headers: new Headers(), blob: async () => new Blob(["A"]) }; });
  expect(await downloadZip(three, "z.zip")).toEqual({ ok: 0, failed: 3, parts: 0, oversized: 0, reason: "context_changed" });
  expect(fetchMock).toHaveBeenCalledTimes(1);
  expect(mocks.saveToDownloadDir).not.toHaveBeenCalled();
});

// 12-15 재확인 지적 2 — 이름을 묻는 사이·저장 권한을 기다리는 사이에 바뀐 것도 잡는다
it("downloadZip — 부르는 쪽이 넘긴(이름 묻기 전의) 문맥이 낡았으면 하나도 받지 않는다", async () => {
  const fetchMock = okFetch(() => new Blob(["A"]));
  vi.stubGlobal("fetch", fetchMock);
  expect(await downloadZip(three, "z.zip", undefined, { old: true } as never)).toMatchObject({ ok: 0, failed: 3, reason: "context_changed" });
  expect(fetchMock).not.toHaveBeenCalled();
});

it("downloadZip — 저장 폴더 권한을 기다리는 사이 바뀌면 브라우저 다운로드로 우회하지 않고 멈춘다", async () => {
  vi.stubGlobal("fetch", okFetch(() => new Blob(["A"])));
  mocks.saveToDownloadDir.mockImplementationOnce(async (_name: string, _blob: Blob, assertCurrent: () => void) => {
    mocks.current.value = false;
    assertCurrent();
    return true;
  });
  // 우회하면 document 가 없는 이 환경에서 터진다 — context_changed 로 끝나야 한다
  expect(await downloadZip(three, "z.zip")).toMatchObject({ ok: 0, failed: 3, reason: "context_changed" });
});

it("buildStoreZip — 8MB 를 넘는 파일도 조각으로 읽은 CRC 가 통째로 센 것과 같다", async () => {
  const bytes = new Uint8Array(9 * 1024 * 1024).map((_, i) => (i * 31) & 0xff);
  const [entry] = await readZip(await buildStoreZip([{ name: "big.bin", blob: new Blob([bytes]) }]));
  let crc = 0xffffffff;
  for (const byte of bytes) { crc ^= byte; for (let k = 0; k < 8; k++) crc = crc & 1 ? 0xedb88320 ^ (crc >>> 1) : crc >>> 1; }
  expect(entry.crc).toBe((crc ^ 0xffffffff) >>> 0);
  expect(entry.size).toBe(bytes.length);
});
