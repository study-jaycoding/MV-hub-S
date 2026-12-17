// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { clearDownloadDir, downloadDirName, pickDownloadDir, saveToDownloadDir, writeIntoDir } from "../src/lib/downloadDir";
import { configureOperationContext } from "../src/app/operationContext";
import { setAccountScope } from "../src/lib/accountScope";

afterEach(() => vi.unstubAllGlobals());

function folders() {
  const handles = new Map<string, unknown>([["downloadDir", { name: "legacy" }]]);
  const transaction = () => {
    const tx = { oncomplete: () => {}, objectStore: () => ({
      put: (handle: unknown, key: string) => { handles.set(key, handle); queueMicrotask(() => tx.oncomplete()); },
      delete: (key: string) => { handles.delete(key); queueMicrotask(() => tx.oncomplete()); },
      get: (key: string) => request(handles.get(key)),
    }) };
    return tx;
  };
  function request(result: unknown) {
    const req = { result, onsuccess: () => {} };
    queueMicrotask(() => req.onsuccess());
    return req;
  }
  vi.stubGlobal("indexedDB", { open: () => request({ transaction }) });
  return handles;
}

it("폴더는 계정·서버별이며 옛 키는 무시하고 본창과 어셋 창 재접속은 공유한다", async () => {
  const handles = folders();
  const connect = (serverOrigin: string, key: string) => configureOperationContext({ key, serverOrigin, ready: true, authority: "local" });
  setAccountScope("a");
  connect("https://ONE.test:443/", "main");
  expect(await downloadDirName()).toBeNull();
  const queryPermission = vi.fn(async () => "granted");
  vi.stubGlobal("showDirectoryPicker", async () => ({ name: "A", queryPermission }));
  await pickDownloadDir();
  setAccountScope("b");
  expect(await downloadDirName()).toBeNull();
  expect(await saveToDownloadDir("x", new Blob())).toBe(false);
  expect(queryPermission).not.toHaveBeenCalled();
  await clearDownloadDir();
  setAccountScope("a");
  connect("https://two.test", "other");
  expect(await downloadDirName()).toBeNull();
  connect("https://one.test", "assets");
  expect(await downloadDirName()).toBe("A");
  await clearDownloadDir();
  expect([...handles.keys()]).toEqual(["downloadDir"]);
});

it("폴더 선택 도중 계정이 바뀌면 어느 쪽에도 등록하지 않는다", async () => {
  const handles = folders();
  setAccountScope("a");
  vi.stubGlobal("showDirectoryPicker", async () => { setAccountScope("b"); return { name: "old" }; });
  await expect(pickDownloadDir()).rejects.toThrow();
  expect([...handles.keys()]).toEqual(["downloadDir"]);
});

it("does not create a file after account changes during folder permission", async () => {
  let current = true;
  const getFileHandle = vi.fn();
  const handle = {
    queryPermission: async () => "prompt",
    requestPermission: async () => { current = false; return "granted"; },
    getFileHandle,
  };
  vi.stubGlobal("indexedDB", {
    open: () => {
      const request: Record<string, unknown> = {};
      queueMicrotask(() => {
        request.result = { transaction: () => ({ objectStore: () => ({ get: () => {
          const get: Record<string, unknown> = {};
          queueMicrotask(() => { get.result = handle; (get.onsuccess as () => void)(); });
          return get;
        } }) }) };
        (request.onsuccess as () => void)();
      });
      return request;
    },
  });
  await expect(saveToDownloadDir("bundle.zip", new Blob(["bytes"]), () => {
    if (!current) throw new Error("context changed");
  })).rejects.toThrow("context changed");
  expect(getFileHandle).not.toHaveBeenCalled();
});

it("aborts the staged write when context changes while opening a writable", async () => {
  let current = true;
  const write = vi.fn();
  const abort = vi.fn();
  const dir = { getFileHandle: async (_name: string, options?: { create?: boolean }) => {
    if (!options?.create) throw Object.assign(new Error("missing"), { name: "NotFoundError" });
    return { createWritable: async () => { current = false; return { write, abort }; } };
  } };
  await expect(writeIntoDir(dir, "bundle.zip", new Blob(["bytes"]), () => {
    if (!current) throw new Error("context changed");
  })).rejects.toThrow("context changed");
  expect(write).not.toHaveBeenCalled();
  expect(abort).toHaveBeenCalledOnce();
});
