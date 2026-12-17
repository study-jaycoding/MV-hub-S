// @vitest-environment jsdom
// Assets 분리 창 — 60회차(Codex): 색·태그·코멘트 저장 실패 안내(ch:flash)를 받아 그릴 자리가 이 창에 없어, 분리 창에서는 실패를 모른 채 지나갔다.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

vi.mock("../src/components/AssetsView", () => ({ AssetsView: () => null }));
vi.mock("../src/components/InfoPopup", () => ({ InfoPopup: () => null }));
vi.mock("../src/components/MediaPreview", () => ({ MediaPreview: () => null }));

import { AssetsWindow } from "../src/components/AssetsWindow";
import { flashMsg } from "../src/lib/flash";
import { EMBED_MODES, openEmbedWindow } from "../src/lib/popupWindows";

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); vi.unstubAllGlobals(); });

it("분리 창도 실패 안내를 보인다", () => {
  act(() => root.render(<AssetsWindow />));
  act(() => flashMsg("색을 저장하지 못했습니다"));
  expect(host.querySelector(".toast")?.textContent).toBe("색을 저장하지 못했습니다"); // 전엔 받을 곳이 없어 아무것도 안 떴다
});

it("영어 화면이면 알림도 번역해 보인다", async () => {
  const { setLang } = await import("../src/lib/i18n");
  act(() => setLang("en"));
  try {
    act(() => root.render(<AssetsWindow />));
    act(() => flashMsg("어셋 창을 열지 못했습니다. 팝업을 허용하고 다시 눌러 주세요."));
    expect(host.querySelector(".toast")?.textContent).toBe("Could not open Assets. Allow pop-ups and try again."); // 전엔 한국어 그대로
    act(() => setLang("ko")); // 떠 있는 알림도 언어를 바꾸면 다시 그린다
    expect(host.querySelector(".toast")?.textContent).toBe("어셋 창을 열지 못했습니다. 팝업을 허용하고 다시 눌러 주세요.");
  } finally { act(() => setLang("ko")); }
});

it("영어 화면이면 태그·색 미수신·숫자 낀 알림도 영어로 보인다(12-17)", async () => {
  const { setLang } = await import("../src/lib/i18n");
  const { ASSET_META_NOT_READY } = await import("../src/components/assets/useAssetMetaActions");
  act(() => setLang("en"));
  try {
    act(() => root.render(<AssetsWindow />));
    act(() => flashMsg(ASSET_META_NOT_READY));
    expect(host.querySelector(".toast")?.textContent).toBe("This folder's tags and colors haven't loaded yet — you can edit them once they load.");
    const { t } = await import("../src/lib/i18n");
    act(() => flashMsg(t("{n}건 로컬 저장됨 · 폴더 보관 예약 실패").replace("{n}", "2")));
    expect(host.querySelector(".toast")?.textContent).toBe("2 saved locally · couldn't schedule folder storage");
  } finally { act(() => setLang("ko")); }
});

it("다른 창에서 언어를 바꾸면(저장소 알림) 이미 열린 이 창도 따라간다", async () => {
  const { getLang, setLang } = await import("../src/lib/i18n");
  act(() => root.render(<AssetsWindow />));
  act(() => flashMsg("어셋 창을 열지 못했습니다. 팝업을 허용하고 다시 눌러 주세요."));
  try {
    localStorage.setItem("ch_lang", "en"); // 다른 창이 저장한 것처럼 — 이 창의 setLang 은 부르지 않는다
    act(() => { window.dispatchEvent(new StorageEvent("storage", { key: "ch_lang", newValue: "en" })); });
    expect(getLang()).toBe("en");
    expect(host.querySelector(".toast")?.textContent).toBe("Could not open Assets. Allow pop-ups and try again.");
  } finally { act(() => setLang("ko")); }
});

it("어셋 팝업을 차단하면 허용 안내를 보인다", () => {
  const open = vi.spyOn(window, "open").mockReturnValue(null);
  try {
    act(() => root.render(<AssetsWindow />));
    act(() => openEmbedWindow(EMBED_MODES.assets));
    expect(host.querySelector(".toast")?.textContent).toContain("팝업");
  } finally { open.mockRestore(); }
});
