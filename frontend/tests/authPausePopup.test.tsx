// @vitest-environment jsdom
// Jay 결정 4B(Codex 3차): 다른 탭 로그아웃으로 멈춘 관리 분리 창은 다른 계정의 로그인이 워크스페이스 범위를 지워도 따라가지 않는다 —
//  따라가면 작업표가 다른 범위로 다시 그려져 쓰던 설명 초안이 사라진다.
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const seen = vi.hoisted(() => [] as (string | undefined)[]);
const account = vi.hoisted(() => ({ key: "a" }));
const authConfig = vi.hoisted(() => vi.fn(() => Promise.resolve({ manage_enabled: true })));
vi.mock("../src/api", () => ({
  api: { authConfig, workspaceOptions: () => Promise.resolve({ workspaces: [] }) },
}));
vi.mock("../src/lib/useManageCaps", () => ({ useManageCaps: () => ({
  loaded: true, contextKey: account.key, exportSessionKey: account.key, identityVerified: true,
}) }));
vi.mock("../src/lib/useManageRealtime", () => ({ useManageRealtime: () => 0 }));
vi.mock("../src/components/manage/DashboardView", () => ({ DashboardView: () => null }));
vi.mock("../src/components/manage/ExportView", () => ({
  ExportView: () => {
    const [result, setResult] = useState("");
    return <button type="button" onClick={() => setResult("계정 A의 저장 실패 사유")}>{result || "저장 결과"}</button>;
  },
}));
vi.mock("../src/components/manage/WorkBoard", () => ({
  WorkBoard: (props: { workspaceId?: string }) => {
    seen.push(props.workspaceId);
    return null;
  },
}));

import { ManageWindow } from "../src/components/ManageWindow";
import { setApiPause } from "../src/lib/http";

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  localStorage.clear();
  seen.length = 0;
  account.key = "a";
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  setApiPause(null);
});

const changeWorkspace = (value: unknown) => {
  if (value === null) localStorage.removeItem("ch.workspaceContext");
  else localStorage.setItem("ch.workspaceContext", JSON.stringify(value));
  window.dispatchEvent(new StorageEvent("storage", { key: "ch.workspaceContext", newValue: value === null ? null : JSON.stringify(value) }));
};

it("멈춘 관리 창은 다른 탭이 지운 워크스페이스 범위를 따라가지 않는다 — 멈추지 않았으면 따라간다", async () => {
  localStorage.setItem("ch.manage.tab", "tasks");
  localStorage.setItem("ch.workspaceContext", JSON.stringify({ scope: "team", id: "ws1", name: "팀" }));
  await act(async () => root.render(<ManageWindow />));
  await act(async () => {});
  const before = seen.at(-1);
  expect(before).toBe("ws1");
  setApiPause("shared");
  await act(async () => changeWorkspace(null)); // 다른 계정의 로그인이 개인 설정을 지웠다
  expect(seen.at(-1)).toBe(before);
  setApiPause(null);
  await act(async () => changeWorkspace({ scope: "team", id: "ws2", name: "다른 팀" }));
  expect(seen.at(-1)).toBe("ws2");
});

it("관리 기능 확인에 실패하면 '비활성화'라고 하지 않고 다시 확인할 수 있다", async () => {
  authConfig.mockRejectedValueOnce(new Error("offline"));
  await act(async () => root.render(<ManageWindow />));
  expect(host.textContent).toContain("확인하지 못했습니다");
  expect(host.textContent).not.toContain("비활성화");
  await act(async () => host.querySelector<HTMLButtonElement>(".manage-empty button")!.click());
  expect(host.querySelector(".manage-tabs")).toBeTruthy();
});

it("완료 탭은 계정 변경과 로그아웃 일시정지 때 이전 작업 결과를 폐기한다", async () => {
  localStorage.setItem("ch.manage.tab", "export");
  const resultButton = () => host.querySelector<HTMLButtonElement>(".manage-window > button")!;
  await act(async () => root.render(<ManageWindow />));
  act(() => resultButton().click());
  expect(resultButton().textContent).toContain("계정 A의 저장 실패 사유");
  account.key = "b";
  await act(async () => root.render(<ManageWindow />));
  expect(resultButton().textContent).toBe("저장 결과");
  act(() => resultButton().click());
  act(() => setApiPause("shared"));
  expect(host.textContent).not.toContain("계정 A의 저장 실패 사유");
  expect(resultButton()).toBeNull();
});
