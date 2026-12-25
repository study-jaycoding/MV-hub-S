// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { api } from "../src/api";
import { ServerConsolePanel } from "../src/components/spotlight/ServerConsolePanel";
import { getLang, setLang } from "../src/lib/i18n";
import { useSpotlightAgentStatus } from "../src/lib/useSpotlightAgentStatus";

function Status() {
  return <ServerConsolePanel {...useSpotlightAgentStatus()} account={null} onCheckAccount={() => {}} />;
}

it.each(["ko", "en"] as const)("shows only the current account hold in %s", async lang => {
  const previous = getLang();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
  const div = document.createElement("div");
  const root = createRoot(div);
  const status = vi.spyOn(api, "agentStatus")
    .mockResolvedValueOnce({ connected: true, hf_hold: "mismatch" })
    .mockResolvedValueOnce({ connected: true, hf_hold: "unknown" })
    .mockResolvedValueOnce({ connected: true });
  const dot = () => div.querySelector<HTMLElement>(".sl-status-dot")!;
  try {
    setLang(lang);
    await act(async () => root.render(<Status />));
    for (const message of lang === "ko" ? [
      "힉스필드 계정이 허브 로그인과 달라 생성을 보내지 않고 기다립니다. 계정을 맞추면 이어집니다.",
      "힉스필드 계정을 확인하지 못해 생성을 보내지 않고 기다립니다. 확인되면 이어집니다.",
    ] : [/does not match/, /could not verify/i]) {
      expect(dot().classList.contains("warn")).toBe(true);
      expect(dot().title).toMatch(message);
      expect(dot().title).not.toMatch(/@|\.\.\.$/);
      expect(div.querySelectorAll("button")[1].title).toBe(dot().title);
      await act(async () => { await vi.advanceTimersByTimeAsync(12000); });
    }
    expect(dot().classList.contains("on")).toBe(true);
    expect(status).toHaveBeenCalledTimes(3);
  } finally {
    await act(async () => root.unmount());
    setLang(previous);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  }
});
