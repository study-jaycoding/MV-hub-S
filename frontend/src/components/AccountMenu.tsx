// 계정·워크스페이스 통합 메뉴 — 힉스필드 사이트의 계정 드롭다운처럼.
// 워크스페이스 전환 + 표시이름 변경 + 로그인 정보/로그아웃을 한 곳에서 관리. Assets 버튼 옆.
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { api } from "../api";
import { APP_EVENTS } from "../lib/appEvents";
import { getAccountNamespace, getConnectionKey } from "../lib/accountScope";
import { getAuthToken } from "../lib/http";
import {
  accountDisplayName,
  accountRoleText,
  type ProviderIdentity,
} from "../lib/accountIdentity";
import { useT } from "../lib/i18n";
import { useEscapeClose } from "../lib/useEscapeClose";
import { useOutsideMouseDown } from "../lib/useOutsideMouseDown";
import { workspaceCommandLabels } from "../lib/workspaceCommand";
import {
  formatTelemetryLastSuccess,
  latestSyncSuccess,
  syncFailedCount,
  syncPendingCount,
  useSyncStatus,
  balanceDeliveryNotices,
} from "../lib/useSyncStatus";
import {
  activeWorkspaceOf,
  reconcileReportedWorkspaceContext,
  sameWorkspace,
  scopedCredits,
  workspaceContextOf,
} from "../lib/workspaceContext";
import { ManageAccount } from "./ManageAccount";
import { MyUsageWindow } from "./MyUsageWindow";
import { usageBasisText, usagePeriodText } from "../lib/creditUsage";
import { SettingsPanel } from "./SettingsPanel";
import { AccountIcon, SettingIcon, SignOutIcon } from "./common/ViewIcons";
import { manageApi } from "../lib/manageApi";
import { formatCredits } from "../lib/formatCredits";
import { formatBalanceTime } from "../lib/format";
import { hasPersonalQuota, quotaUncertainty, showsWorkspacePool, useMyCreditQuota } from "../lib/myCreditQuota";
import type { Account, ReportedHfStatus, Workspace, WorkspaceContext } from "../types";

// 게이지 분모 규칙(Jay 지정): MILLIONVOLT(본사 공용 워크스페이스)는 고정 200,000.
// 그 외 워크스페이스는 배정된 프로젝트들의 '예산 한도' 합(관리창 프로젝트 설정)을 분모로
// 쓰고, 예산 미설정·조회 실패일 때만 이 상수로 폴백한다. (CLI 는 총 한도를 안 줌 —
// account status·workspace list·transactions 모두 잔액/차감만.)
const MONTHLY_CREDIT_MAX = 200000;
const FIXED_MAX_WORKSPACE = "MILLIONVOLT";
// 점 세그먼트 게이지(힉스필드 스타일)의 총 칸 수.
const DOT_COUNT = 20;
// 메뉴 키보드 이동·첫 초점의 대상 — 단추 + 단추처럼 누르는 칸(머리 = 내 계정, 잔액 = 대시보드: 안에 블록·게이지가 있어 div 로 둔다)
const MENU_ITEMS = 'button:not(:disabled), [role="button"][tabindex="0"]';

export function AccountMenu({
  provider,
  account,
  onProviderUpdated,
  onLogout,
  onWorkspaceSwitched,
  workspaceContext,
  onWorkspaceContextChange,
  onImported,
  localHub,
  manageEnabled,
  onOpenMcp,
  onOpenManage,
}: {
  provider: ProviderIdentity | null;
  account?: Account | null;
  onProviderUpdated: (p: ProviderIdentity) => void;
  onLogout?: () => void;
  onWorkspaceSwitched: (context: WorkspaceContext) => void; // 전환 완료 — 전환된 공간(토스트 표시용)
  workspaceContext: WorkspaceContext;
  onWorkspaceContextChange: (context: WorkspaceContext) => void;
  onImported?: (msg: string) => void; // 라이브러리 변경 후 리로드+안내(휴지통 이동 등)
  localHub?: boolean; // 로컬 허브(MV_agent, AUTH off) = 내 CLI 가 이 PC 에 있음 → 워크스페이스 전환 가능
  manageEnabled?: boolean; // PM 관리 기능 on — 꺼진 서버엔 예산(planning) 조회를 아예 안 보낸다
  onOpenMcp?: () => void;
  onOpenManage?: () => void; // PM 대시보드(프로젝트 관리 창) — 그 창을 쓸 수 있는 계정만 받는다. '워크스페이스 잔액'을 누르면 연다
}) {
  const [list, setList] = useState<Workspace[]>([]);
  const [reported, setReported] = useState<ReportedHfStatus | null>(null);
  const [open, setOpen] = useState(false);
  const [manageOpen, setManageOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [usageOpen, setUsageOpen] = useState(false);
  const openManageAccount = () => {
    setOpen(false);
    setManageOpen(true);
  };
  const openDashboard = () => {
    setOpen(false);
    onOpenManage?.();
  };
  const [cliVersions, setCliVersions] = useState<{ key: string; required: string | null; app: string | null }>({ key: "", required: null, app: null });
  const ref = useRef<HTMLDivElement>(null);
  const avatarRef = useRef<HTMLButtonElement>(null);
  // 계정 상태 요청이 진행되는 동안 사용자가 공간을 바꿔도 오래된 응답이 선택을 되돌리지 않게
  // 비동기 콜백은 항상 가장 최신 컨텍스트를 읽는다.
  const workspaceContextRef = useRef(workspaceContext);
  workspaceContextRef.current = workspaceContext;
  // 목록 조회 순번 — 겹친 조회(최초 로드 + 메뉴 열기)에서 **늦게 도착한 옛 응답**이 최신 잔액·이름을
  // 덮지 않게 한다. 전환과는 무관한 보호다(전환은 이제 네트워크를 안 탄다).
  const listSeqRef = useRef(0);
  const cliSeqRef = useRef(0);
  const mountedRef = useRef(true);
  const connectionScope = `${getAccountNamespace()}\0${getConnectionKey()}\0${getAuthToken() ?? ""}`;
  const identityKey = `${connectionScope}\0${account?.email ?? provider?.email ?? ""}\0${!!localHub}`;
  const requestKey = `${identityKey}\0${workspaceContext.scope}:${workspaceContext.id ?? ""}`;
  const requestKeyRef = useRef(requestKey);
  requestKeyRef.current = requestKey;
  const identityKeyRef = useRef(identityKey);
  identityKeyRef.current = identityKey;
  const listRunRef = useRef<{ key: string; promise: Promise<void> } | null>(null);
  const listRefreshAgain = useRef<string | null>(null);
  const listRefreshRef = useRef<() => void>(() => {});
  const cliRunRef = useRef<{ key: string; promise: Promise<void> } | null>(null);
  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; listSeqRef.current++; cliSeqRef.current++; };
  }, []);
  useLayoutEffect(() => {
    listSeqRef.current++;
    listRunRef.current = null;
    listRefreshAgain.current = null;
  }, [requestKey]);
  useLayoutEffect(() => {
    cliSeqRef.current++;
    cliRunRef.current = null;
    setList([]);
    setReported(null);
  }, [identityKey]);
  const t = useT();
  const popRef = useRef<HTMLDivElement>(null);
  const [popPos, setPopPos] = useState<{ top: number; right: number } | null>(null);
  const closeMenu = useCallback(() => setOpen(false), []);
  const closeMenuOnEscape = useCallback(() => {
    setOpen(false);
    avatarRef.current?.focus();
  }, []);
  // 이 상태는 이 PC의 로컬 outbox에만 의미가 있다. 공유 서버 화면에서는 불필요한 폴링을 하지 않는다.
  const sync = useSyncStatus(!!localHub);
  const syncPending = sync ? syncPendingCount(sync) : 0;
  const syncFailed = sync ? syncFailedCount(sync) : 0;
  const syncDead = Math.max(0, sync?.account_report_dead || 0);
  const syncError = sync?.account_report_last_error || sync?.last_error || undefined;
  const balanceNotices = sync ? balanceDeliveryNotices(sync) : [];
  const syncBreakdown = sync
    ? `생성정보 ${sync.pending || 0}건 · 계정/거래 ${sync.account_report_pending || 0}건 · 격리 ${syncDead}건`
    : undefined;

  // 워크스페이스 라이브(클릭 전환 가능) 조건 = 이 PC 에 내 CLI 가 있을 때.
  //  · 비로그인(AUTH off, 로컬 개발): 원래부터 라이브.
  //  · 로컬 허브(localHub: MV_agent, AUTH off)에서 팀서버 로그인한 경우도 CLI 가 이 PC 에 있으니
  //    라이브 — /api/workspaces(목록·select)가 로컬 CLI 를 직접 호출하므로 클릭 전환이 그대로 작동.
  //  · 공유 서버 본체(AUTH on): CLI 가 내 것이 아닐 수 있어 읽기전용(에이전트 보고값 표시).
  const liveMode = !account || !!localHub;
  //  startedAt 을 주면 '조회를 시작할 때의 변경 순번' 과 비교해, 그 사이 공간이 바뀌었으면(씬 탭 클릭·
  //  메뉴 선택·전환 완료) 늦게 도착한 옛 CLI 값으로 되돌리지 않는다(코덱스 P2). 값 비교로는 부족하다 —
  //  같은 값으로 되돌아온 뒤 도착한 옛 응답을 못 거른다. 전환 직후 호출(switchTo)에는 주지 않는다.
  //  ★CLI 가 물고 있는 공간을 **앱 선택으로 채택하지 않는다**(2026-09-11). 허브는 더 이상 전역을 바꾸지
  //   않고, 에이전트가 생성 직전에 요청의 공간으로 맞춘다 — 그래서 `is_selected` 는 '마지막으로 생성한
  //   공간' 이지 '사용자가 고른 공간' 이 아니다. 그 값을 채택하면 방금 고른 공간이 되돌아간다.
  //   reconcileReportedWorkspaceContext 규칙만 쓴다: 확정된 팀은 **이름만 보완**, 아직 모를 때(unknown)만 씨앗으로 채택.
  const acceptLiveWorkspaces = useCallback((items: Workspace[], startedSeq?: number) => {
    if (startedSeq !== undefined && startedSeq !== listSeqRef.current) return; // 늦게 온 옛 목록
    setList(items);
    const currentContext = workspaceContextRef.current;
    const next = reconcileReportedWorkspaceContext(currentContext, items);
    if (next !== currentContext) onWorkspaceContextChange(next);
  }, [onWorkspaceContextChange]);
  const acceptReportedStatus = useCallback((status: ReportedHfStatus) => {
    setReported(status);
    // 공유 서버에서는 메뉴 선택이 "조회/생성 대상"이다. 최초 진입 때만 에이전트가 보고한
    // 현재 CLI 공간을 기본값으로 삼는다. 저장 필터에서 id만 복원된 팀 컨텍스트는 같은 id의
    // 보고값으로 이름까지 보완하되, 이후 사용자가 고른 다른 공간은 새 보고가 와도 유지한다.
    const currentContext = workspaceContextRef.current;
    const next = reconcileReportedWorkspaceContext(currentContext, status.workspaces || []);
    if (!sameWorkspace(currentContext, next) || currentContext.name !== next.name) {
      onWorkspaceContextChange(next);
    }
  }, [onWorkspaceContextChange]);
  const refreshWorkspaces = useCallback(() => {
    if (connectionScope !== `${getAccountNamespace()}\0${getConnectionKey()}\0${getAuthToken() ?? ""}`) return Promise.resolve();
    if (listRunRef.current?.key === requestKey) return listRunRef.current.promise;
    const ticket = ++listSeqRef.current;
    const token = getAuthToken();
    const valid = () => mountedRef.current && requestKeyRef.current === requestKey &&
      listSeqRef.current === ticket && token === getAuthToken() &&
      connectionScope === `${getAccountNamespace()}\0${getConnectionKey()}\0${getAuthToken() ?? ""}`;
    const run = (liveMode
      ? api.workspaces().then((items) => { if (valid()) acceptLiveWorkspaces(items, ticket); })
      : api.accountHf().then((status) => {
        if (!Array.isArray(status.workspaces)) throw new Error("워크스페이스 보고를 확인할 수 없습니다.");
        if (valid()) acceptReportedStatus(status);
      }))
      .catch(() => {}) // Host 콘솔이 실패 원인을 기록한다. 이미 받은 잔액은 보존한다.
      .finally(() => {
        if (listRunRef.current?.promise === run) listRunRef.current = null;
        if (valid() && listRefreshAgain.current === requestKey) {
          listRefreshAgain.current = null;
          listRefreshRef.current();
        }
      });
    listRunRef.current = { key: requestKey, promise: run };
    return run;
  }, [acceptLiveWorkspaces, acceptReportedStatus, connectionScope, liveMode, requestKey]);
  const refreshCli = useCallback(() => {
    if (connectionScope !== `${getAccountNamespace()}\0${getConnectionKey()}\0${getAuthToken() ?? ""}`) return Promise.resolve();
    if (cliRunRef.current?.key === identityKey) return cliRunRef.current.promise;
    const ticket = ++cliSeqRef.current;
    const token = getAuthToken();
    const run = Promise.allSettled([
      Promise.resolve().then(() => api.cliCheck()),
      Promise.resolve().then(() => api.consoleSummary()),
    ]).then(([check, summary]) => {
      if (!mountedRef.current || identityKeyRef.current !== identityKey ||
        cliSeqRef.current !== ticket || token !== getAuthToken()) return;
      const required = check.status === "fulfilled" ? check.value.required : null;
      const app = summary.status === "fulfilled" && summary.value.local_worker === true
        ? summary.value.cli?.version : null;
      setCliVersions({ key: identityKey,
        required: typeof required === "string" ? required.trim() || null : null,
        app: typeof app === "string" ? app.trim() || null : null });
    }).finally(() => { if (cliRunRef.current?.promise === run) cliRunRef.current = null; });
    cliRunRef.current = { key: identityKey, promise: run };
    return run;
  }, [connectionScope, identityKey]);
  useEffect(() => { void refreshWorkspaces(); }, [refreshWorkspaces]);
  useEffect(() => { void refreshCli(); }, [refreshCli]);
  useEffect(() => {
    listRefreshRef.current = () => { void refreshWorkspaces(); };
    const refresh = () => {
      if (listRunRef.current?.key === requestKey) listRefreshAgain.current = requestKey;
      else void refreshWorkspaces();
    };
    window.addEventListener(APP_EVENTS.creditsChanged, refresh);
    return () => window.removeEventListener(APP_EVENTS.creditsChanged, refresh);
  }, [refreshWorkspaces, requestKey]);
  // 팝업은 body 로 옮겨 그린다(아래 createPortal) — 상단바 안에 있으면 모달 막에 덮인다.
  //  그래서 바깥클릭 판정에 팝업 자신도 함께 넘긴다. 안 그러면 메뉴 안을 눌러도 닫힌다.
  useOutsideMouseDown(ref, closeMenu, open, popRef, true);
  // 캡처 단계에서 Esc 를 소비해 뒤의 라이브러리 전역 Esc(선택 해제)까지 전달되지 않게 한다.
  useEscapeClose(closeMenuOnEscape, open, true, true);
  // 아바타 버튼 기준 위치. 상단바는 앱 바깥 틀(.app)의 flex 칸이라 본문만 스크롤되고 제자리에
  //  남는다(창 자체는 스크롤되지 않는다 — 실측). 그래서 창 크기만 따라가면 된다.
  //  설정·내 계정 창도 메뉴와 같은 자리(아바타 바로 밑)에 연다(Jay 2026-11-16) — 전엔 CSS 고정 자리(창 오른쪽 끝)라 아바타와 떨어져 떴다.
  const anchored = open || manageOpen || settingsOpen;
  useLayoutEffect(() => {
    if (!anchored) return;
    const place = () => {
      const r = avatarRef.current?.getBoundingClientRect();
      if (r) setPopPos({ top: Math.round(r.bottom + 8), right: Math.round(window.innerWidth - r.right) });
    };
    place();
    window.addEventListener("resize", place);
    return () => window.removeEventListener("resize", place);
  }, [anchored]);
  const menuReady = open && popPos !== null;
  useLayoutEffect(() => {
    if (menuReady) popRef.current?.querySelector<HTMLElement>(MENU_ITEMS)?.focus();
  }, [menuReady]);
  // 메뉴를 열 때마다 워크스페이스/보고값을 새로고침 — 에이전트 동기화·계정상태 보고가 나중에
  // 끝나도 즉시 반영된다(예전엔 마운트 때 한 번만 받아 '미연결'이 옛 상태로 박혀 있었다).
  useEffect(() => {
    if (!open) return;
    void refreshWorkspaces();
    void refreshCli();
  }, [open, refreshWorkspaces, refreshCli]);
  useEffect(() => { if (manageOpen) void refreshCli(); }, [manageOpen, refreshCli]);
  const cliVersion = `${cliVersions.key === identityKey ? cliVersions.required ?? "확인 안 됨" : "확인 안 됨"} (기준) / ${cliVersions.key === identityKey ? cliVersions.app ?? "확인 안 됨" : "확인 안 됨"} (앱)`;

  // 표시할 워크스페이스 목록 — 하우스=라이브, 그 외=에이전트 보고값.
  const wsList = liveMode ? list : reported?.workspaces || [];
  const workspaceLabels = workspaceCommandLabels(
    wsList.flatMap((workspace) => workspace.name
      ? [{ id: workspace.id, name: workspace.name }]
      : []),
  );
  // 플랜 라벨 기준 = **앱이 고른 공간**. 예전엔 CLI 가 물고 있는 공간(`is_selected`)을 썼는데,
  // 허브는 이제 그 전역을 바꾸지 않아(에이전트가 제출 직전에 맞춘다) 앱 선택과 어긋난다.
  // 활성 워크스페이스 = 선택된 팀, 없으면 개인(name=null). 잔여 크레딧 표시용.
  // 하단 상태줄(useAccountStatus)도 같은 규칙을 쓴다 — 두 곳의 숫자가 어긋나지 않게.
  const activeWs = activeWorkspaceOf(wsList, workspaceContext);
  // 게이지 분모 = 활성 워크스페이스에 배정된 프로젝트들의 '예산 한도' 합(관리창 프로젝트 설정).
  // 프로젝트마다 예산이 달라 워크스페이스별로 다른 분모가 적용된다. 메뉴를 열 때마다 재조회해
  // 예산 수정이 곧 반영되고, 미설정·실패면 null → 아래에서 상수 폴백.
  // MILLIONVOLT 는 고정 한도(상수) 사용 — 예산 조회를 건너뛴다.
  const [budgetMax, setBudgetMax] = useState<number | null>(null);
  const activeWsId = activeWs?.id || null;
  const fixedMaxWs = activeWs?.name === FIXED_MAX_WORKSPACE;
  // 예산 재조회 시점: 마운트·워크스페이스 변경·메뉴가 '열리는' 순간만. 닫히는 전이(true→false)
  // 에서 같은 워크스페이스를 다시 조회하던 것 제거. 관리창에서 바뀐 예산은 다음 열기 때 갱신.
  const budgetFetchedWsRef = useRef<string | null>(null);
  useEffect(() => {
    if (!activeWsId || fixedMaxWs || manageEnabled === false || workspaceContext.scope === "team") {
      // 관리 기능이 꺼진 서버엔 planning 라우트가 없다 — 프로젝트 수만큼 404 를 만들지 않는다.
      setBudgetMax(null);
      budgetFetchedWsRef.current = null;
      return;
    }
    if (!open && budgetFetchedWsRef.current === activeWsId) return; // 닫힘 전이 — 재조회 없음
    budgetFetchedWsRef.current = activeWsId;
    let alive = true;
    (async () => {
      try {
        const r = await api.projects("my", false, activeWsId);
        const plans = await Promise.all(
          (r.projects || []).map((p) => manageApi.getPlanning(p.id).catch(() => null)),
        );
        const sum = plans.reduce((acc, plan) => acc + (plan?.budget_credits ?? 0), 0);
        if (alive) setBudgetMax(sum > 0 ? sum : null);
      } catch {
        if (alive) setBudgetMax(null);
      }
    })();
    return () => {
      alive = false;
    };
  }, [activeWsId, fixedMaxWs, open, manageEnabled, workspaceContext.scope]);
  const quotaWorkspaceId = manageEnabled !== false && workspaceContext.scope === "team"
    ? workspaceContext.id || null : null;
  const quotaState = useMyCreditQuota(quotaWorkspaceId, identityKey, open);
  const myQuota = quotaState.value;
  const personalQuota = hasPersonalQuota(myQuota) ? myQuota : null;
  // 그룹 한도가 없거나(제한 없음) 그룹에 들지 않았으면(미배정) 내 몫이 없다 — 대신 워크스페이스 잔액을 남은
  //  크레딧으로 보이고, 고리는 잔액 ÷ 이번 충전 달 총량(정기 + 긴급 충전, 서버 pool_total)으로 그린다(Jay 2026-09-29).
  //  총량을 모르면(구서버·충전 미설정) 숫자만 보이고 고리는 그리지 않는다.
  const poolQuota = Boolean(quotaWorkspaceId) && showsWorkspacePool(myQuota);
  // 견적·미확인 건수는 '내 사용량'의 불확실성이다 — 잔액을 보일 때는 뜻이 없어 숨긴다.
  const uncertainty = poolQuota ? "" : quotaUncertainty(myQuota);
  // 아래 칸(Limit · User group, Jay 2026-11-06 시안) — 한도 있는 그룹 = 남은 몫 / 내 한도, 한도 없는 그룹 = ∞, 그룹 없음 = —.
  //  기간·사용량·할당 출처는 줄의 풀이 글(title)로.
  const limitTitle = personalQuota
    ? `${personalQuota.limit_period === "day" ? "일" : personalQuota.limit_period === "week" ? "주" : "월"} 한도 ${formatCredits(personalQuota.quota)}` +
      ` · ${personalQuota.limit_mode === "group" ? "내 사용" : "사용"} ${uncertainty ? "≈ " : ""}${formatCredits(personalQuota.used)}` +
      (personalQuota.limit_mode === "group" ? ` · 그룹 사용 ${formatCredits(personalQuota.group_used)} · 그룹 전체가 함께 쓰는 한도`
        : ` · ${personalQuota.source === "auto" ? "그룹 크레딧" : "매니저가 지정한 할당 크레딧"}`)
    : myQuota?.source === "unlimited" ? "그룹 한도 없음(제한 없음) — 워크스페이스 잔액 안에서 씁니다"
    : myQuota?.source === "unassigned" ? "그룹에 들지 않았습니다 — 워크스페이스 잔액 안에서 씁니다"
    : quotaState.loading ? "확인 중" : "확인 불가";
  const groupName = myQuota?.group_name || (myQuota?.source === "unassigned" ? "None" : "—");
  // Usage 줄 — 새 서버(기준·지원 표시가 있음)면 창을 열 수 있고, 미배정은 my-quota 가 사용을 안 세므로 '—'.
  const usageEntry = Boolean(myQuota?.usage_supported || myQuota?.basis) && myQuota?.source !== "unavailable";
  const usageShown = Boolean(myQuota?.basis) && myQuota?.source !== "unassigned" && myQuota?.source !== "unavailable";
  const usageText = usageShown && myQuota ? `${myQuota.estimated_count > 0 ? "≈ " : ""}${formatCredits(myQuota.used)}` : "—";
  const usageTitle = myQuota?.basis ? [
    t("내 사용량 창 열기"),
    [usageBasisText(myQuota, t), usagePeriodText(myQuota)].filter(Boolean).join(" · "),
    myQuota.collected_at_ms != null ? `${t("수집 시각")} ${new Date(myQuota.collected_at_ms).toLocaleString()}` : "",
    myQuota.basis === "api" && myQuota.failed_refunded_count ? t("오류 보고 후 전액 환불 {count}건").replace("{count}", String(myQuota.failed_refunded_count)) : "",
    uncertainty,
  ].filter(Boolean).join("\n") : t("내 사용량 창 열기");
  const gaugeMax = quotaWorkspaceId
    ? poolQuota ? myQuota?.pool_total ?? 0 : personalQuota?.quota ?? 0
    : budgetMax ?? MONTHLY_CREDIT_MAX;

  // 크레딧 — 하우스는 활성 워크스페이스 잔액, 비-하우스는 에이전트가 보고한 내 잔액.
  // 숫자로 정규화 — CLI 가 문자열/누락/이상값을 줘도 NaN·Infinity 로 링/aria/CSS 가 깨지지 않게 한다.
  // 잔액 = 고른 공간의 값만. 폴백 없음, 못 찾으면 미확인(null) — 규칙은 scopedCredits 한 곳에 있다.
  const balanceMeta = !liveMode ? activeWs?.balance_meta : undefined;
  const confirmedCredits = balanceMeta?.credits_c != null ? balanceMeta.credits_c / 100 : balanceMeta?.credits;
  const activeCredits = balanceMeta ? typeof confirmedCredits === "number" && Number.isFinite(confirmedCredits) ? confirmedCredits : null : scopedCredits(wsList, workspaceContext);
  const creditTimeTitle = !liveMode ? formatBalanceTime(balanceMeta ?? { basis: "legacy_snapshot" }) : undefined;
  const displayedCredits = quotaWorkspaceId && !poolQuota ? personalQuota?.remaining ?? null : activeCredits;
  const gaugeCredits = displayedCredits != null ? Math.max(0, displayedCredits) : null;
  // 게이지 채움 비율 = 남은 크레딧 / 예산 한도(0~100% 클램프 — 탑업으로 한도 초과해도 안 넘침).
  const creditPct =
    gaugeCredits != null && gaugeMax > 0
      ? Math.max(0, Math.min(100, (gaugeCredits / gaugeMax) * 100))
      : null;
  // 켜진 점 개수 = 비율×칸수. 크레딧이 조금이라도 남았으면 최소 1칸은 켠다.
  const litDots =
    creditPct != null
      ? Math.min(
          DOT_COUNT,
          Math.max(gaugeCredits && gaugeCredits > 0 ? 1 : 0, Math.round((creditPct / 100) * DOT_COUNT)),
        )
      : 0;
  // 아바타 링 배경 — conic 라임 호가 남은 비율(상단바·드롭다운 두 아바타에 공용).
  const ringStyle =
    creditPct != null
      ? { background: `conic-gradient(var(--accent) ${creditPct * 3.6}deg, rgba(255,255,255,0.12) 0)` }
      : undefined;
  const ringOn = creditPct != null ? " on" : "";
  // 로그인 계정이면 그 계정 이름이 우선(가입 시 설정한 표시이름). 비로그인이면 제공자 이름.
  const displayName = accountDisplayName(account, provider);
  const roleText = accountRoleText(account);
  const initial = (displayName[0] || "?").toUpperCase();

  // ★전환은 **동기**다 — 허브에 아무것도 안 보낸다. 앱이 고른 공간이 곧 생성 대상이고, 에이전트가
  //  제출 직전에 요청에 박힌 그 공간으로 CLI 를 맞춘다. 예전엔 허브에 `workspace set` 을 시켜 CLI
  //  전역을 맞췄다 — 왕복 1.4초가 걸렸고, 그 전역을 에이전트와 나눠 쓰는 바람에 '확인 뒤 제출 전' 에
  //  끼어드는 과금 경합이 있었다(2026-09-11 에 생성 호출의 HIGGSFIELD_WORKSPACE_ID 로 못 박았다).
  const switchTo = (id: string | null) => {
    const target = id ? wsList.find((w) => w.id === id) : null;
    const context = id
      ? workspaceContextOf(target)
      : ({ scope: "personal", id: null, name: null } as WorkspaceContext);
    closeMenu();
    onWorkspaceContextChange(context);
    onWorkspaceSwitched(context);
  };

  return (
    <div className="acct-menu" ref={ref}>
      {/* 아바타 링 = 남은 크레딧 비율(힉스필드처럼 테두리로 표시). 크레딧 없으면 링 없이 아바타만. */}
      <button
        ref={avatarRef}
        type="button"
        className="acct-avatar-btn"
        onClick={() => setOpen((v) => !v)}
        aria-haspopup="menu"
        aria-expanded={open}
        title={
          `${displayName}${account && roleText ? ` · ${roleText}` : ""}` +
          (activeCredits != null
            ? `\n워크스페이스 잔액 ${formatCredits(activeCredits)} 크레딧`
            : "") +
          "\n워크스페이스·계정 관리"
        }
      >
        <span className={"acct-ring" + ringOn} style={ringStyle}>
          <span className="acct-avatar">{initial}</span>
        </span>
      </button>

      {open && popPos && createPortal(
        // 높이는 아바타 아래에 남은 화면까지만 — 워크스페이스가 많으면 메뉴가 화면보다 길어져, 아래의 설정·계정 관리·로그아웃에 닿을 수
        //  없었다(화면에 고정된 메뉴라 페이지 스크롤로도 안 내려간다 — 조작 규칙 50). 넘치면 메뉴 안에서 스크롤한다(app-shell.css).
        <div className="acct-pop" ref={popRef} style={{ top: popPos.top, right: popPos.right, maxHeight: `calc(100vh - ${popPos.top + 8}px)` }}
          onKeyDown={(event) => {
            if (!["Tab", "ArrowDown", "ArrowUp"].includes(event.key)) return;
            const items = [...event.currentTarget.querySelectorAll<HTMLElement>(MENU_ITEMS)];
            if (!items.length) return;
            const at = items.indexOf(document.activeElement as HTMLElement);
            if (event.key === "Tab") {
              if (event.shiftKey ? at === 0 : at === items.length - 1) {
                // 포털의 DOM 순서 대신 아바타를 기준으로 앞뒤 화면 탐색을 이어 간다.
                closeMenuOnEscape();
                if (event.shiftKey) event.preventDefault();
              }
              return;
            }
            event.preventDefault();
            event.stopPropagation();
            items[(at + (event.key === "ArrowDown" ? 1 : items.length - 1)) % items.length].focus();
          }}>
          {/* 머리(아바타·이름·이메일·역할)를 누르면 '내 계정' 창 — 따로 있던 Manage Account 줄을 대신한다(Jay 2026-10-22) */}
          <div
            className="acct-head acct-head-btn"
            role="button"
            tabIndex={0}
            title="내 계정"
            onClick={openManageAccount}
            onKeyDown={(e) => {
              if (e.key !== "Enter" && e.key !== " ") return;
              e.preventDefault();
              openManageAccount();
            }}
          >
            <span className={"acct-ring acct-ring-lg" + ringOn} style={ringStyle}>
              <span className="acct-av-lg">{initial}</span>
            </span>
            <div className="acct-id">
              <div className="acct-name"><AccountIcon />{displayName}</div>
              {/* 이메일은 한 줄(잘림 OK), 역할은 별도 줄에 여러 줄 허용 → "Admin/Product Manager" 안 잘림 */}
              <div className="acct-sub">
                {account
                  ? account.email
                  : activeWs
                    ? `${activeWs.plan_type} workspace`
                    : provider?.email || "로컬 계정"}
              </div>
              {account && roleText && (
                <div className="acct-role">{roleText}</div>
              )}
            </div>
          </div>

          {localHub && sync && (
            <div className="acct-sync-state" title={syncBreakdown}>
              <span>{formatTelemetryLastSuccess(latestSyncSuccess(sync))}</span>
              <span>{syncPending > 0 ? `대기 ${syncPending}건` : "대기 없음"}</span>
            </div>
          )}

          {/* 생성정보와 계정·거래 보고 실패를 합쳐 노출한다. 세부 대기 건수는 위 상태 title로 확인. */}
          {sync && syncFailed > 0 && (
            <div className="acct-sync-warn" title={syncError}>
              ⚠ 매니징 동기화 {syncFailed}건 실패{syncDead > 0 ? ` · ${syncDead}건 격리` : ""}{syncFailed > syncDead ? " — 다음 동기화 때 재시도" : ""}{syncPending > syncFailed ? ` (대기 ${syncPending})` : ""}
            </div>
          )}
          {balanceNotices.map((notice) => <div key={notice.text} className="acct-sync-warn" title={notice.title}>{notice.text}</div>)}

          {/* Setting · Sign Out — 이름 밑 한 줄 반반 칸(Jay 12-11 시안 B). 워크스페이스가 많아도 열자마자 닿는다. '내 계정'은 위 머리를 눌러 연다 */}
          <div className="acct-actions">
            <button
              className="acct-action"
              onClick={() => {
                setOpen(false);
                setSettingsOpen(true);
              }}
            >
              <SettingIcon />{t("Setting")}
            </button>
            {onLogout && (
              <button
                className="acct-action acct-signout"
                onClick={() => {
                  setOpen(false);
                  onLogout();
                }}
              >
                <SignOutIcon />Sign Out
              </button>
            )}
          </div>
          <div className="acct-sep" />

          {/* 워크스페이스 — 로그인 계정은 내 에이전트가 보고한 검증된 값(읽기전용),
              비로그인(AUTH off)만 서버 CLI 라이브·전환 가능. 전환은 각자 자기 로컬 CLI에서. */}
          <div className="acct-sec-label">{t("워크스페이스")}</div>
          {!liveMode && reported && !reported.reported ? (
            <div className="acct-hint">
              내 힉스필드 미연결 — 내 PC에서 에이전트(<code>push_agent --watch</code>)를 실행하면 표시됩니다.
            </div>
          ) : (
            wsList.map((w) => {
              // 이름 없는(name=null) 워크스페이스 = 개인 워크스페이스(힉스필드는 사용자 이름으로 표시).
              const isPersonal = !w.name;
              const itemContext = workspaceContextOf(w);
              const selected = sameWorkspace(workspaceContext, itemContext);
              const inner = (
                <span className="acct-item-main">
                  <span className="acct-item-name">
                    <span className="acct-item-name-txt">
                      {isPersonal ? displayName : workspaceLabels.get(w.id) ?? w.name}
                    </span>
                    {/* 선택 표시 = 배지 라임(✓ 대체). 크레딧은 오른쪽 끝(옛 ✓ 자리). */}
                    <span className={"acct-item-plan" + (selected ? " on" : "")}>
                      {isPersonal ? `${t("개인")}·${w.plan_type}` : w.plan_type}
                    </span>
                    <span className="acct-item-credits">
                      {formatCredits(w.credits)} 크레딧
                    </span>
                  </span>
                  <span className="acct-item-meta">{w.user_role}</span>
                </span>
              );
              // 로컬 허브는 실제 CLI까지 전환한다. 공유 서버에서는 내 에이전트가 생성 직전에
              // 이 선택값으로 CLI를 전환하므로, 여기서는 라이브러리/생성 대상만 바꾼다.
              return liveMode ? (
                <button
                  key={w.id}
                  className={"acct-item" + (selected ? " on" : "")}
                  // 개인 워크스페이스도 실제 id 로 select 한다(CLI 1.x). 예전엔 개인=unselect 였는데,
                  // 1.x 는 unset 이면 account status 실패=생성 꺼짐 → 개인 id 로 set 해야 생성 유지.
                  onClick={() => switchTo(w.id)}
                >
                  {inner}
                </button>
              ) : (
                <button
                  key={w.id}
                  type="button"
                  className={"acct-item" + (selected ? " on" : "")}
                  onClick={() => {
                    onWorkspaceContextChange(itemContext);
                    onWorkspaceSwitched(itemContext);
                  }}
                >
                  {inner}
                </button>
              );
            })
          )}

          {/* 잔여 크레딧(힉스필드 스타일) — "Credits  N left" + 점 세그먼트 게이지(남은 비율).
              로그인 계정=내 에이전트 보고값(검증), 비로그인=라이브 활성 워크스페이스 */}
          {(quotaWorkspaceId || activeCredits != null && creditPct != null) && (
            // 누르면 PM 대시보드(프로젝트 관리 창) — 그 창을 쓸 수 있는 계정만(onOpenManage 를 받은 때만) 눌린다(Jay 2026-10-22)
            <div
              className={"acct-credits" + (onOpenManage ? " acct-credits-btn" : "")}
              {...(onOpenManage
                ? {
                    role: "button",
                    tabIndex: 0,
                    title: "대시보드 열기",
                    onClick: openDashboard,
                    onKeyDown: (e: React.KeyboardEvent) => {
                      if (e.key !== "Enter" && e.key !== " ") return;
                      e.preventDefault();
                      openDashboard();
                    },
                  }
                : {})}
            >
              {/* 위 칸 Credits = 워크스페이스 잔액(값은 회색) + 점 게이지(모두 이 칸, Jay 2026-11-06 시안). 점의 뜻은 ? 풀이 글에 */}
              <div className="acct-credits-top">
                <span className="acct-credits-label">
                  Credits
                  <span
                    className="acct-credits-q"
                    title={personalQuota
                      ? "워크스페이스 남은 크레딧 · 점 = 내 남은 몫 ÷ 내 한도"
                      : poolQuota
                        ? myQuota?.pool_total != null // 0 은 '모름'이 아니다 — 이번 달 충전 0
                          ? `워크스페이스 남은 크레딧 · 점 = 이번 달 충전 ${formatCredits(myQuota.pool_total)} 중 남은 양`
                          : "워크스페이스 남은 크레딧 · 공용 잔액 안에서 씁니다"
                        : "남은 크레딧"}
                    aria-hidden="true"
                  >?</span>
                </span>
                <span className="acct-credits-left" title={creditTimeTitle}>
                  {activeCredits == null ? "확인 불가" : `${formatCredits(activeCredits)} left`}
                  {onOpenManage ? <span className="acct-credits-chev" aria-hidden="true">›</span> : null}
                </span>
              </div>
              {gaugeMax > 0 && creditPct != null ? (
              <div
                className="acct-dots"
                role="meter"
                aria-label={poolQuota ? "워크스페이스 남은 크레딧" : quotaWorkspaceId ? "내 남은 크레딧" : "Credits remaining"}
                aria-valuemin={0}
                aria-valuemax={gaugeMax}
                aria-valuenow={Math.min(gaugeMax, gaugeCredits ?? 0)}
              >
                {Array.from({ length: DOT_COUNT }, (_, i) => (
                  <span key={i} className={"acct-dot" + (i < litDots ? " on" : "")} />
                ))}
              </div>
              ) : null}
            </div>
          )}
          {/* 아래 칸 = 내 한도 + 사용자 그룹(팀 공간만) — 그룹을 옮겨도 따로 붙는 글·색 없음(Jay 2026-11-06) */}
          {quotaWorkspaceId && (
            <div className="acct-limit">
              <div className="acct-limit-row" title={limitTitle}>
                <span className="acct-limit-label">Limit</span>
                {personalQuota ? (
                  <span className="acct-limit-val">
                    <b>{(myQuota?.basis ? myQuota.estimated_count > 0 : uncertainty) ? "≈ " : ""}{formatCredits(personalQuota.remaining)}</b> / {formatCredits(personalQuota.quota)}
                  </span>
                ) : myQuota?.source === "unlimited" ? (
                  <span className="acct-limit-val acct-limit-inf" aria-label="제한 없음">∞</span>
                ) : (
                  <span className="acct-limit-val">—</span>
                )}
              </div>
              {(usageEntry || usageShown) && (
                // Usage 줄 — 숫자를 누르면 '내 사용량' 창. 기준·기간·환불·미확인 같은 작은 글씨는 숫자의 풀이 글로(Jay 2026-11-17 시안)
                <div className="acct-limit-row">
                  <span className="acct-limit-label">Usage</span>
                  {usageEntry ? (
                    <button type="button" className="acct-usage-num" title={usageTitle} aria-haspopup="dialog"
                      aria-label={`Usage ${usageText} · ${t("내 사용량 창 열기")}`}
                      onClick={() => { setOpen(false); avatarRef.current?.focus(); setUsageOpen(true); }}>
                      {usageText}<span className="acct-credits-chev" aria-hidden="true">›</span>
                    </button>
                  ) : (
                    <span className="acct-limit-val" title={usageTitle}>{usageText}</span>
                  )}
                </div>
              )}
              <div className="acct-limit-row acct-limit-sep">
                <span className="acct-limit-label">User group</span>
                <span className="acct-limit-val">{groupName}</span>
              </div>
              {quotaState.loading ? null : !myQuota || myQuota.source === "unavailable" ? <div className="acct-quota-note">{t("확인 불가")}</div> : null}
            </div>
          )}

          {/* 'HF 생성물 체크'·'HF 삭제물 체크'는 설정 패널로 이동(중복 제거). Setting·Sign Out 은 이름 밑으로 옮김(Jay 12-11) */}
        </div>,
        document.body,
      )}

      {/* 설정·계정 관리도 상단바 밖(body)에서 그린다 — 안에 두면 생성 결과 창의 어두운 막에
          똑같이 덮인다(2026-09-15 Jay). 두 패널 모두 position:fixed — 자리는 anchor(아바타 밑, 메뉴와 같은 자리). */}
      {manageOpen && createPortal(
        <ManageAccount
          provider={provider}
          account={account}
          onClose={() => setManageOpen(false)}
          onProviderUpdated={onProviderUpdated}
          plan={activeWs?.plan_type ?? null}
          credits={activeCredits}
          cliVersion={cliVersion}
          anchor={popPos}
        />,
        document.body,
      )}

      {usageOpen && quotaWorkspaceId && <MyUsageWindow key={requestKey} workspaceId={quotaWorkspaceId} accountKey={identityKey} onClose={() => { setUsageOpen(false); avatarRef.current?.focus(); }} />}
      {settingsOpen && createPortal(
        <SettingsPanel
          anchor={popPos}
          onClose={() => setSettingsOpen(false)}
          onImported={onImported}
          onOpenMcp={onOpenMcp ? () => { setOpen(false); avatarRef.current?.focus(); onOpenMcp(); } : undefined}
        />,
        document.body,
      )}
    </div>
  );
}
