import { useEffect, useRef, useState } from "react";
import { getAccountNamespace, getConnectionKey } from "../../lib/accountScope";
import type { CreditPlanView } from "../../lib/creditPlan";
import { getAuthToken, isHttpStatus, isRouteMissing } from "../../lib/http";
import { manageApi } from "../../lib/manageApi";
import { reconcileValueState } from "../../lib/stateReconciliation";

/** 크레딧 풀·그룹·잔액 이력 — 사용량 화면의 카드·그룹 표·그래프가 한 번 읽은 값을 같이 쓴다.
 *  공간·계정·연결이 바뀔 때만 비운다 — 같은 범위의 주기 재조회는 성공 응답으로만 바꾼다(깜빡임, 2026-12-17). */
export function useCreditPlan(scope: "all" | "mine", workspaceId: string | undefined, reloadSignal: number, paused = false) {
  const [view, setView] = useState<CreditPlanView | null>(null);
  const [error, setError] = useState("");
  const [settled, setSettled] = useState(""); // 응답(성공·실패)을 한 번이라도 받은 범위
  const scopeRef = useRef("");
  const fetchScope = JSON.stringify([scope, workspaceId, getAccountNamespace(), getConnectionKey(), getAuthToken()]);

  useEffect(() => {
    const account = getAccountNamespace(), connection = getConnectionKey(), token = getAuthToken();
    if (scopeRef.current !== fetchScope) {
      scopeRef.current = fetchScope;
      setView(null); setError("");
    }
    if (!workspaceId || paused) return;
    let active = true;
    const current = () => active && account === getAccountNamespace() && connection === getConnectionKey() && token === getAuthToken();
    manageApi.creditPlan(workspaceId)
      .then((next) => {
        if (!current()) return;
        setSettled(fetchScope);
        setView((previous) => reconcileValueState(previous, next));
        setError("");
      })
      .catch((reason) => {
        const denied = active && isHttpStatus(reason, 401, 403); // 401 은 토큰을 먼저 지우므로 current() 로 버리기 전에 본다
        if (!denied && !current()) return;
        setSettled(fetchScope);
        // 구서버(라우트 없음)·로그인 또는 권한 상실(401·403)은 구역 자체를 숨긴다 — 오류 배너로 대시보드를 어지럽히지 않는다.
        if (denied || isRouteMissing(reason)) { setView(null); setError(""); return; }
        setError(`크레딧 풀을 불러오지 못했습니다. ${String(reason)}`);
      });
    return () => { active = false; };
  }, [fetchScope, workspaceId, reloadSignal, paused]);

  // 범위가 바뀐 첫 렌더(아직 effect 전)에도 옛 범위의 값을 내주지 않는다
  const loading = Boolean(workspaceId) && !paused && settled !== fetchScope;
  return !workspaceId || scopeRef.current !== fetchScope ? { view: null, error: "", loading } : { view, error, loading };
}
