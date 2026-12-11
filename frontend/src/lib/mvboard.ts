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
  status: (scope: "local" | "source" | "full" = "full", signal?: AbortSignal) => scope === "source"
    ? withRequestTimeout(timeout => jsonFetch<MvboardStatus>("/api/mvboard/status?scope=source", {
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    }), 5000, "서버 판 확인 불가")
    : jsonFetch<MvboardStatus>(`/api/mvboard/status?scope=${scope}`, { signal }),
  install: (status: MvboardStatus) => jsonFetch("/api/mvboard/install", {
    method: "POST", body: jsonBody({ manifest_sha256: status.server?.manifest_sha256, expect_current: status.local?.version ?? null }),
  }),
  rollback: (status: MvboardStatus) => jsonFetch("/api/mvboard/rollback", {
    method: "POST", body: jsonBody({ expect_current: status.local?.version ?? null }),
  }),
  launch: () => jsonFetch("/api/mvboard/launch", { method: "POST", body: "{}" }),
};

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
      // local 은 작은 설치 정보와 프로세스 이름만 봐서 가볍다 — Board 탭 라임(실행 중)이 5초 안에 바뀌게
      const interval = scope === "full" && fast.current && !focus ? 1000 : scope === "local" ? 5000 : 30000;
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
