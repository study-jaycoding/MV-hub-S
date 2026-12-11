import { useEffect, useRef, useState } from "react";
import { jsonBody, jsonFetch, withRequestTimeout } from "./http";

export interface MvboardStatus {
  state: "installed" | "unpublished" | "unavailable" | "damaged" | "not_installed" | "up_to_date" | "update_available" | "installing" | "restart_required" | "rollback_available";
  server: { version: string; manifest_sha256: string } | null;
  local: { version: string; manifest_sha256?: string; previous_version: string | null; damaged?: boolean } | null;
  running: boolean | null;
  progress?: { stage: "copying" | "checking"; percent: number };
}

export const mvboardApi = {
  status: (scope: "local" | "source" | "full" = "full", signal?: AbortSignal) => scope === "full"
    ? jsonFetch<MvboardStatus>("/api/mvboard/status?scope=full", { signal })
    // local 도 끊는다 — 한 번이 멈추면 다음 조회가 영영 안 나가 Board 탭 색이 굳는다(Jay 12-11)
    : withRequestTimeout(timeout => jsonFetch<MvboardStatus>(`/api/mvboard/status?scope=${scope}`, {
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    }), scope === "source" ? 5000 : 4000, scope === "source" ? "서버 판 확인 불가" : "MV Board 상태 확인 불가"),
  install: (status: MvboardStatus) => jsonFetch("/api/mvboard/install", {
    method: "POST", body: jsonBody({ manifest_sha256: status.server?.manifest_sha256, expect_current: status.local?.version ?? null }),
  }),
  rollback: (status: MvboardStatus) => jsonFetch("/api/mvboard/rollback", {
    method: "POST", body: jsonBody({ expect_current: status.local?.version ?? null }),
  }),
  launch: () => jsonFetch("/api/mvboard/launch", { method: "POST", body: "{}" }),
};

/** Board 탭: 꺼져 있고 팀 공개판이 지금 판과 다르면 그 판으로 바꾼 뒤 연다(Jay 12-11). 켜져 있으면 그 창이 앞으로 온다.
 *  설정에서 그 판으로부터 되돌렸으면(previous) 다시 올리지 않는다. 공개판을 못 보거나 설치가 실패하면 지금 판으로 연다. */
export async function launchLatest(current: MvboardStatus, onUpdating: (version: string | null) => void): Promise<"updated" | "kept" | "same"> {
  let result: "updated" | "kept" | "same" = "same";
  const local = current.local;
  if (local && current.running === false) {
    const server = await mvboardApi.status("source").then(found => found.server, () => null);
    if (server && server.manifest_sha256 !== local.manifest_sha256 && server.version !== local.previous_version) {
      onUpdating(server.version);
      try {
        await mvboardApi.install({ ...current, server });
        result = "updated";
        window.dispatchEvent(new Event("mvboard-changed"));
      } catch { result = "kept"; } finally { onUpdating(null); }
    }
  }
  await mvboardApi.launch();
  // 열렸으면 탭이 다음 조회를 기다리지 않고 바로 '켜짐'으로 — 조회가 곧 확정한다(Jay 12-11 "바로바로")
  window.dispatchEvent(new CustomEvent("mvboard-changed", { detail: { running: true } }));
  return result;
}

export const mvboardStateText: Record<MvboardStatus["state"], string> = {
  installed: "설치됨",
  unpublished: "아직 팀에 공개된 판이 없습니다", unavailable: "팀 공개판 확인 불가", damaged: "설치 정보 손상",
  not_installed: "설치 안 됨", up_to_date: "최신", update_available: "새 판 있음", installing: "설치 중",
  restart_required: "MV Board를 닫고 다시 열어 주세요", rollback_available: "최신 · 이전 판으로 되돌리기 가능",
};

export function useMvboardStatus(scope: "local" | "source" | "full" | null = "full", busy = false) {
  const [status, setStatus] = useState<MvboardStatus | null>(null);
  const [error, setError] = useState("");
  const latest = useRef(status);
  latest.current = status;
  const fast = useRef(false);
  fast.current = busy || status?.state === "installing";
  useEffect(() => {
    if (scope === null) return;
    let active = true;
    let pending = false;
    let request: AbortController | null = null;
    let last = -Infinity;
    let seq = 0;
    const refresh = async (replace = false, focus = false) => {
      // local 은 작은 설치 정보와 프로세스 이름만 봐서 가볍다 — 켜져 있으면 0.5초(끄면 곧 색이 돌아오게), 꺼져 있으면 5초.
      // 켜져 있을 때 창이 다시 앞으로 오면(보드를 닫으면 그렇다) 바로 본다. 꺼져 있을 때 focus 는 5초 묶음 그대로.
      const running = latest.current?.running;
      const interval = scope === "full" && fast.current && !focus ? 1000 : scope === "local" ? (running ? (focus ? 0 : 500) : 5000) : 30000;
      if (!replace && (pending || Date.now() - last < interval)) return;
      request?.abort(); // 바뀐 뒤엔 가는 조회를 끊고 새로 — 늦게 온 옛 결과가 새 상태를 덮지 않게
      const mine = ++seq;
      last = Date.now();
      pending = true;
      const controller = request = new AbortController();
      try {
        if (scope === "full" && !latest.current) {
          const local = await mvboardApi.status("local", controller.signal);
          if (active && mine === seq) setStatus(local);
        }
        const result = await mvboardApi.status(scope, controller.signal);
        if (active && mine === seq) { setStatus(result); setError(""); }
      } catch { if (active && mine === seq) setError("MV Board 상태를 확인하지 못했습니다"); }
      finally { if (mine === seq) { pending = false; request = null; } }
    };
    void refresh();
    const timer = window.setInterval(() => { void refresh(); }, 250); // 간격보다 잘게 — 같으면 한 번씩 건너뛴다
    const onFocus = () => { void refresh(false, true); };
    const onVisible = () => { if (document.visibilityState === "visible") onFocus(); };
    const onChanged = (event: Event) => {
      if ((event as CustomEvent<{ running?: boolean }>).detail?.running) {
        setStatus(previous => previous && { ...previous, running: true });
        if (latest.current) latest.current = { ...latest.current, running: true };
      }
      void refresh(true);
    };
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("mvboard-changed", onChanged);
    return () => {
      active = false; request?.abort(); window.clearInterval(timer);
      window.removeEventListener("focus", onFocus); document.removeEventListener("visibilitychange", onVisible); window.removeEventListener("mvboard-changed", onChanged);
    };
  }, [scope]);
  return { status, error };
}
