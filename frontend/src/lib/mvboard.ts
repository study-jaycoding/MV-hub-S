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
    const refresh = async (force = false, focus = false) => {
      // local 은 작은 설치 정보와 프로세스 이름만 봐서 가볍다 — 켜면 5초, 끄면 1초 안에 Board 탭 색이 바뀌게
      const interval = scope === "full" && fast.current && !focus ? 1000 : scope === "local" ? (latest.current?.running ? 1000 : 5000) : 30000;
      if (pending || (!force && Date.now() - last < interval)) return;
      last = Date.now();
      pending = true;
      request = new AbortController();
      try {
        if (scope === "full" && !latest.current) {
          const local = await mvboardApi.status("local", request.signal);
          if (active) setStatus(local);
        }
        const result = await mvboardApi.status(scope, request.signal);
        if (active) { setStatus(result); setError(""); }
      } catch { if (active) setError("MV Board 상태를 확인하지 못했습니다"); }
      finally { pending = false; request = null; }
    };
    void refresh();
    const timer = window.setInterval(() => { void refresh(); }, 1000);
    const onFocus = () => { void refresh(false, true); };
    const onChanged = () => { void refresh(true); };
    window.addEventListener("focus", onFocus);
    window.addEventListener("mvboard-changed", onChanged);
    return () => { active = false; request?.abort(); window.clearInterval(timer); window.removeEventListener("focus", onFocus); window.removeEventListener("mvboard-changed", onChanged); };
  }, [scope]);
  return { status, error };
}
