import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { api } from "../api";
import { fmtWhen, timestampMs } from "../lib/format";
import { getLang, useT } from "../lib/i18n";
import { isRouteMissing } from "../lib/http";
import { displayThumb, hideBrokenImg, showLoadedImg } from "../lib/media";
import {
  filterNotificationItems,
  filterNotificationsByCategory,
  markAllReleaseNotificationsRead,
  markNotificationListRead,
  markReleaseNotificationRead,
  mergeReleaseAnnouncementNotifications,
  notificationBadgeText,
  NOTIFICATION_CATEGORY_LABELS,
  releaseNotificationAction,
  serverMovedNotification,
  serverRelocationNotification,
  syncReleaseNotifications,
  unreadNotificationCount,
  type NotificationCategory,
  type NotificationTab,
  type ReleaseNotification,
} from "../lib/notificationCenter";
import {
  getReleaseBellStatus,
  getReleaseUpdateStatus,
  isReleaseUpdateRunning,
  pollFailureMessage,
  releaseUpdateMessage,
  startReleaseUpdate,
} from "../lib/releaseUpdate";
import { sharedApi } from "../lib/sharedApi";
import { libraryStatsFresh } from "../lib/statsFreshness";
import { updateNoticeApi } from "../lib/updateNotices";
import { useEscapeClose } from "../lib/useEscapeClose";
import { useOutsideMouseDown } from "../lib/useOutsideMouseDown";
import { reloadNow } from "../lib/unloadGuard"; // 앱이 스스로 하는 새로고침 — 서버 주소를 바꾼 뒤라 묻지 않고 진행한다
import type { NotificationComment } from "../types";
import { Grad, TopIcon } from "./TopIcon";

type CenterItem =
  | ({ source: "comment" } & NotificationComment)
  | ({ source: "update" } & ReleaseNotification);

const CATEGORY_ORDER: NotificationCategory[] = ["all", "comment", "update"];

export function NotificationCenter({
  commentUnreadCount,
  hasUnreadComments,
  onOpenComment,
  onChanged,
}: {
  commentUnreadCount?: number;
  hasUnreadComments: boolean;
  onOpenComment: (genId: string) => void;
  onChanged: () => void;
}) {
  const t = useT();
  // 알림 본문(코멘트 내용)은 사용자 데이터라 그대로 두고, UI 문구·날짜만 언어를 따른다.
  const dateLocale = getLang() === "en" ? "en-US" : "ko-KR";
  const [open, setOpen] = useState(false);
  const [tab, setTab] = useState<NotificationTab>("unread"); // 처음엔 안 읽은 것부터(Jay 2026-11-05)
  const [category, setCategory] = useState<NotificationCategory>("all");
  const [categoryOpen, setCategoryOpen] = useState(false);
  const [comments, setComments] = useState<NotificationComment[]>([]);
  const [releaseItems, setReleaseItems] = useState<ReleaseNotification[]>([]);
  const [unreadComments, setUnreadComments] = useState(
    commentUnreadCount ?? (hasUnreadComments ? 1 : 0),
  );
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  // 업데이트 실행 확인창(항목별)과 실행 진행 상태 — 패널을 닫아도 진행 문구는 유지된다.
  const [confirmUpdateId, setConfirmUpdateId] = useState<string | null>(null);
  const [updateRun, setUpdateRun] = useState<{ active: boolean; message: string } | null>(null);
  // 이사 전환은 확인창 없이 곧바로 실행되므로, 진행·실패를 그 알림 자리에 붙여 보여준다
  // (성공하면 화면이 통째로 새로고침되므로 남는 것은 실패 문구뿐이다).
  const [relocateRun, setRelocateRun] = useState<
    { id: string; busy: boolean; message: string } | null
  >(null);
  const ref = useRef<HTMLDivElement>(null);
  const panelRef = useRef<HTMLElement>(null);
  const [panelPos, setPanelPos] = useState<{ top: number; right: number } | null>(null);
  const commentsSupportedRef = useRef(true);
  const commentsLoadSeqRef = useRef(0);
  // 공지(시스템 알림) 조회 세대 — 읽음 처리가 세대를 올려 진행 중이던 조회 응답을 버린다(코덱스 레인B P2).
  const bellSeq = useRef(0);
  const releaseLoadSeqRef = useRef(0);
  const updatePollRef = useRef<number | null>(null);
  // 세대 토큰 — 진행 중이던 fetch가 stop 이후 돌아와 타이머를 부활시키는 것을 막는다.
  const updatePollSeqRef = useRef(0);

  const stopUpdatePoll = useCallback(() => {
    updatePollSeqRef.current += 1;
    if (updatePollRef.current !== null) {
      window.clearTimeout(updatePollRef.current);
      updatePollRef.current = null;
    }
  }, []);
  useEffect(() => stopUpdatePoll, [stopUpdatePoll]);

  useEffect(() => {
    setUnreadComments(commentUnreadCount ?? (hasUnreadComments ? 1 : 0));
  }, [commentUnreadCount, hasUnreadComments]);
  // 벨이 보이는 숫자 vs 라이브러리 통계가 준 숫자 — 60초 폴링(아래)은 둘이 같을 때만 건너뛴다. 타이머에서 읽으므로 ref.
  const badgeRef = useRef({ shown: unreadComments, given: commentUnreadCount ?? (hasUnreadComments ? 1 : 0) });
  useEffect(() => {
    badgeRef.current = { shown: unreadComments, given: commentUnreadCount ?? (hasUnreadComments ? 1 : 0) };
  });

  const loadComments = useCallback(async (showLoading = false) => {
    if (!commentsSupportedRef.current) {
      if (showLoading) setError(t("알림 목록은 백엔드 업데이트 후 사용할 수 있습니다."));
      return;
    }
    const seq = ++commentsLoadSeqRef.current;
    if (showLoading) setLoading(true);
    try {
      const items = await api.notificationComments();
      if (seq !== commentsLoadSeqRef.current) return;
      setComments(items);
      const listedUnread = items.filter((item) => item.unread).length;
      setUnreadComments(Math.max(listedUnread, commentUnreadCount ?? 0));
      setError("");
    } catch (loadError) {
      if (seq !== commentsLoadSeqRef.current) return;
      if (isRouteMissing(loadError)) commentsSupportedRef.current = false;
      if (showLoading) setError(t("코멘트 알림을 불러오지 못했습니다."));
    } finally {
      if (seq === commentsLoadSeqRef.current) setLoading(false);
    }
  }, [commentUnreadCount, t]);

  const loadBell = useCallback(() => {
    if (document.visibilityState === "hidden") return;
    const seq = ++bellSeq.current;
    void getReleaseBellStatus().then((status) => {
      // sync는 저장소에도 쓰므로 응답 순번부터 검사한다.
      if (seq !== bellSeq.current) return;
      const items = syncReleaseNotifications(status, window.localStorage);
      setReleaseItems((current) => [...current.filter((item) => item.kind !== "completed"), ...items]);
    }).catch(() => {}); // 로컬 API를 쓸 수 없으면 직전 표시 유지
  }, []);

  const loadReleaseItems = useCallback(() => {
    const seq = ++releaseLoadSeqRef.current;
    const relocation = sharedApi
      .sharedServerRelocation()
      .then((info) => ({ ok: true as const, value: info }))
      .catch(() => ({ ok: false as const })); // 구버전 백엔드·비 릴리스 설치본 — 직전값 유지
    const announcements = updateNoticeApi.list()
      .then((items) => ({ ok: true as const, value: items }))
      .catch(() => ({ ok: false as const })); // 구 공유 서버는 기능 미지원 — 직전값 유지
    void Promise.all([relocation, announcements]).then(([moveResult, noticeResult]) => {
      if (seq !== releaseLoadSeqRef.current) return; // 그사이 읽음 처리·새 조회가 있었다 — 옛 응답
      setReleaseItems((current) => {
        const localItems = current.filter(
          (item) => item.kind !== "relocation" && item.kind !== "moved" && item.kind !== "announcement",
        );
        const serverNotices = noticeResult.ok ? noticeResult.value : current
          .filter((item) => item.kind === "announcement")
          .map((item) => ({
            id: item.noticeId || "",
            version: item.version,
            file: "",
            released_at: item.created_at,
            pinned: false,
            announcement_revision: item.noticeRevision || 0,
            announced_at: item.created_at,
            unread: item.unread,
          }));
        const updateItems = mergeReleaseAnnouncementNotifications(localItems, serverNotices);
        // 알림 모양(읽음 여부 포함)은 **반영하는 지금** 저장된 표식으로 만든다 — 조회가 도는 동안 누른 읽음을 늦은 응답이
        // '안읽음'으로 덮지 않게(Codex 리뷰 P2, 2026-10-02).
        const moved = moveResult.ok
          ? serverRelocationNotification(moveResult.value, window.sessionStorage)
            || serverMovedNotification(moveResult.value, window.localStorage)
          : current.find((item) => item.kind === "relocation" || item.kind === "moved") || null;
        return moved ? [moved, ...updateItems] : updateItems;
      });
    });
  }, []);

  // 릴리스(시스템) 소식 + 경량 코멘트 배지(stats)는 닫혀 있어도 60초마다 확인한다.
  // ★배지 폴링 보강(코덱스): 라이브러리 자동 리로드는 compose 탭·유휴 my 탭에선 돌지 않아
  // stats props 만으로는 벨 숫자가 무기한 낡을 수 있다. 탭과 무관한 stats 전용 API
  // (/generations-stats — 본문·썸네일 없는 집계만)로 가볍게 보강한다. 실패는 조용히 무시
  // (props·다음 주기가 폴백). 상세 목록(notificationComments)은 여전히 열림 동안만.
  useEffect(() => {
    const refreshBadge = () => {
      if (document.visibilityState === "hidden") return;
      loadReleaseItems();
      // 라이브러리가 10초 안에 받아 반영했고 벨 숫자가 그것과 같으면 같은 것을 다시 묻지 않는다(70회차).
      //  다르면(벨이 스스로 받은 수가 남았는데 라이브러리의 새 수가 props 와 같아 동기화가 안 돈 경우) 묻는다 — 낡은 수가 남지 않게(Codex 리뷰 P2).
      //  받은 값을 따로 쓰지 않으므로(건너뛰기만) 읽음 처리 직후의 숫자를 옛 값으로 되돌릴 일이 없다.
      const badge = badgeRef.current;
      if (libraryStatsFresh(10_000) && badge.shown === badge.given) return;
      api
        .generationStats()
        .then((stats) => {
          setUnreadComments((previous) => {
            if (typeof stats.unread_count === "number") return stats.unread_count; // 신백엔드: 정확 수
            if (stats.has_unread) return Math.max(previous, 1); // 구백엔드: 존재만 표시
            return 0;
          });
        })
        .catch(() => {});
    };
    let badgeTimer: number | undefined;
    let versionTimer: number | undefined;
    const stop = () => {
      window.clearInterval(badgeTimer);
      window.clearInterval(versionTimer);
      bellSeq.current++;
      releaseLoadSeqRef.current++;
    };
    const resume = () => {
      stop();
      if (document.visibilityState === "hidden") return;
      refreshBadge();
      loadBell();
      badgeTimer = window.setInterval(refreshBadge, 60_000);
      versionTimer = window.setInterval(loadBell, 300_000);
    };
    resume();
    document.addEventListener("visibilitychange", resume);
    return () => {
      stop();
      document.removeEventListener("visibilitychange", resume);
    };
  }, [loadReleaseItems, loadBell]);

  // 코멘트 '상세 목록'(본문·썸네일 payload)은 패널이 열려 있을 때만 조회한다(R4 A-4).
  // 닫힌 동안의 벨 숫자는 ①stats props(라이브러리 리로드 — 단 compose·유휴 my 탭에선 안 돎)
  // ②위의 탭 무관 경량 stats 60초 폴링이 함께 담당한다(최장 60초 지연은 허용 계약 —
  // 숨은 탭 복귀 시엔 바로 갱신). 열리는 순간의 최초 로드는 openPanel 의
  // loadComments(true)가 담당하고, 이 효과는 '열린 동안'의 60초 재갱신만 맡는다.
  // ★타이머는 `open` 이 바뀔 때만 다시 만든다(2026-09-12, C-16). 종전에는 `loadComments` 도
  //  의존성이라, 그 함수의 의존성인 **미읽음 수가 바뀔 때마다 60초 타이머가 처음부터 다시**
  //  시작했다. 미읽음 수를 바꾸는 배지 폴은 10초 주기다(`useCommentBadgePoll` 기본값) —
  //  수가 60초보다 자주 바뀌면 이 재갱신은 **한 번도 일어나지 않는다.**
  //  최신 함수는 ref 로 집어 온다. (`t` 는 `useT()` 가 모듈 함수를 돌려주므로 안정적이다.)
  const loadCommentsRef = useRef(loadComments);
  loadCommentsRef.current = loadComments;
  useEffect(() => {
    if (!open) return;
    let timer: number | undefined;
    const refresh = () => {
      if (document.visibilityState !== "hidden") void loadCommentsRef.current(false);
    };
    const schedule = (event?: Event) => {
      window.clearInterval(timer);
      if (document.visibilityState === "hidden") return;
      if (event) refresh();
      timer = window.setInterval(refresh, 60_000);
    };
    schedule();
    document.addEventListener("visibilitychange", schedule);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", schedule);
    };
  }, [open]);

  const close = useCallback(() => {
    setOpen(false);
    setCategoryOpen(false);
    setConfirmUpdateId(null);
  }, []);
  // 패널은 body 로 옮겨 그린다(아래 createPortal) — 상단바 안에 있으면 모달 막에 덮인다.
  //  그래서 바깥클릭 판정에 패널 자신도 함께 넘긴다. 안 그러면 패널 안을 눌러도 닫힌다.
  useOutsideMouseDown(ref, close, open, panelRef);
  // Esc 는 안쪽부터 한 겹씩 — 분류 메뉴 → 업데이트 확인 → 패널(2026-10-10 실측: 분류 메뉴를 닫으려던 Esc 에 패널까지 닫혔다).
  useEscapeClose(
    () => {
      if (categoryOpen) setCategoryOpen(false);
      else if (confirmUpdateId) setConfirmUpdateId(null);
      else close();
    },
    open,
    true,
    true,
  );
  // 벨 자리 기준 위치(옛 CSS 의 top: calc(100% + 9px) / right: 0 과 같은 자리).
  //  상단바는 앱 바깥 틀(.app)의 flex 칸이라 본문만 스크롤되고 제자리에 남는다
  //  (창 자체는 스크롤되지 않는다 — 실측). 그래서 창 크기만 따라가면 된다.
  useLayoutEffect(() => {
    if (!open) return;
    const place = () => {
      const r = ref.current?.getBoundingClientRect();
      if (r) setPanelPos({ top: Math.round(r.bottom + 9), right: Math.round(window.innerWidth - r.right) });
    };
    place();
    window.addEventListener("resize", place);
    return () => window.removeEventListener("resize", place);
  }, [open]);

  const allItems = useMemo<CenterItem[]>(() => {
    const mixed: CenterItem[] = [
      ...comments.map((item) => ({ ...item, source: "comment" as const })),
      ...releaseItems.map((item) => ({ ...item, source: "update" as const })),
    ];
    return mixed.sort((a, b) => timestampMs(b.created_at) - timestampMs(a.created_at));
  }, [comments, releaseItems]);
  const visibleItems = useMemo(
    () => filterNotificationItems(filterNotificationsByCategory(allItems, category), tab),
    [allItems, category, tab],
  );
  const unreadTotal = unreadNotificationCount(unreadComments, releaseItems);
  const hiddenUnreadComments = Math.max(
    0,
    unreadComments - comments.filter((item) => item.unread).length,
  );

  const openPanel = () => {
    setOpen((value) => {
      if (!value) {
        void loadComments(true);
        loadReleaseItems();
      }
      return !value;
    });
  };

  // 업데이트 알림 본문은 저장된 한국어 원문 대신 표시 시점 언어로 조립한다(버전은 치환).
  const releaseText = (item: ReleaseNotification) => {
    if (item.kind === "relocation") {
      // 이름이 등록돼 있으면 이름만 — 주소는 이름이 없을 때만 드러낸다. 확인창이 없으므로
      // '누르면 무슨 일이 일어나는지'를 이 한 줄이 반드시 담는다.
      return item.serverName
        ? t("'{name}' 서버가 새 위치로 이동했습니다. 누르면 전환되고 다시 로그인합니다.")
            .replace("{name}", item.serverName)
        : t("공유 서버가 새 주소로 이사했습니다: {url}. 누르면 전환되고 다시 로그인합니다.")
            .replace("{url}", item.displayUrl ?? item.url ?? "");
    }
    if (item.kind === "moved") {
      return item.serverName
        ? t("'{name}' 서버 주소가 바뀌었습니다: {url}. 이 PC 는 이미 새 주소에 연결돼 있습니다.")
            .replace("{name}", item.serverName).replace("{url}", item.url || "")
        : t("공유 서버 주소가 바뀌었습니다: {url}. 이 PC 는 이미 새 주소에 연결돼 있습니다.").replace("{url}", item.url || "");
    }
    if (item.kind === "announcement") {
      return t("{v} 업데이트가 등록되었습니다").replace("{v}", `v${item.version}`);
    }
    return t("{v}로 업데이트되었습니다").replace("{v}", `v${item.version}`);
  };

  const openComment = (item: NotificationComment) => {
    const wasUnread = item.unread;
    close();
    if (!wasUnread) {
      onOpenComment(item.gen_id);
      return;
    }
    commentsLoadSeqRef.current += 1; // 진행 중인 옛 목록 응답이 낙관적 읽음을 되돌리지 못하게 한다.
    setLoading(false);
    setComments((current) =>
      current.map((comment) => comment.id === item.id ? { ...comment, unread: false } : comment),
    );
    setUnreadComments((count) => Math.max(0, count - 1));
    // seen 저장 뒤 패널을 열어, 패널의 즉시 재조회가 같은 코멘트를 다시 NEW로 그리는 경쟁을 막는다.
    api.markGenCommentSeen(item.id)
      .then(onChanged)
      .catch(() => {
        setComments((current) =>
          current.map((comment) => comment.id === item.id ? { ...comment, unread: true } : comment),
        );
        setUnreadComments((count) => count + 1);
      })
      .finally(() => onOpenComment(item.gen_id));
  };

  const openRelease = (item: ReleaseNotification) => {
    if (item.kind === "completed") bellSeq.current++;
    setReleaseItems((current) =>
      current.map((candidate) =>
        candidate.id === item.id
          ? markReleaseNotificationRead(candidate, window.localStorage, window.sessionStorage)
          : candidate,
      ),
    );
    if (item.kind === "announcement" && item.noticeId && item.noticeRevision) {
      releaseLoadSeqRef.current++; // 진행 중이던 조회가 방금의 읽음 표시를 되돌리지 않게
      void updateNoticeApi
        .seen(item.noticeId, item.noticeRevision)
        .then(() => loadReleaseItems(), () => loadReleaseItems()); // 성공·실패 모두 서버 상태로 재조회
    }
    // 이사=클릭 즉시 전환(확인창 없음), 새 버전=그 자리에서 한 번 더 묻기. 판정은 한곳(lib).
    const action = releaseNotificationAction(
      item.kind,
      !!updateRun?.active || !!relocateRun?.busy,
    );
    if (action === "relocate") void runRelocate(item);
    else if (action === "confirm") setConfirmUpdateId((current) => (current === item.id ? null : item.id));
  };

  // 공유 서버 주소 전환 — 백엔드가 공지를 다시 읽어 재검증한 뒤 주소를 바꾸고 로그아웃시킨다.
  // 성공하면 새 주소 기준으로 다시 로그인해야 하므로 화면을 통째로 새로 연다.
  // 실패하면(공지 변경·새 주소 무응답 등) 전환은 일어나지 않는다 — 사유를 그 알림 자리에
  // 남겨, 옛 주소를 그대로 쓰고 있다는 사실이 드러나게 한다.
  const runRelocate = async (item: ReleaseNotification) => {
    if (!item.url) return;
    setRelocateRun({ id: item.id, busy: true, message: t("공유 서버 주소를 전환하는 중") });
    try {
      await sharedApi.sharedServerRelocate(item.url, Number(item.version));
    } catch (relocateError) {
      setRelocateRun({
        id: item.id,
        busy: false,
        message: `${t("전환하지 못했습니다 — 옛 주소를 그대로 씁니다")}: ${String((relocateError as Error)?.message || relocateError)}`,
      });
      return;
    }
    reloadNow();
  };

  const runUpdate = async (item: ReleaseNotification) => {
    setConfirmUpdateId(null);
    setUpdateRun({ active: true, message: t("업데이트 실행기를 준비하는 중") });
    try {
      await startReleaseUpdate();
    } catch (startError) {
      setUpdateRun({
        active: false,
        message: `${t("업데이트를 시작하지 못했습니다")}: ${String((startError as Error)?.message || startError)}`,
      });
      return;
    }
    const startedAt = Date.now();
    stopUpdatePoll();
    const seq = updatePollSeqRef.current;
    let firstFailedAt: number | null = null;
    // 재귀 setTimeout — setInterval은 느린 fetch가 겹칠 수 있다(코덱스 검토).
    const schedule = () => {
      if (seq !== updatePollSeqRef.current) return;
      updatePollRef.current = window.setTimeout(poll, 2000);
    };
    const poll = async () => {
      updatePollRef.current = null;
      if (seq !== updatePollSeqRef.current) return;
      if (Date.now() - startedAt > 15 * 60_000) {
        setUpdateRun({
          active: false,
          message: t(
            "업데이트 확인이 오래 걸립니다 — 설정의 업데이트 섹션과 업데이트 로그(%LOCALAPPDATA%\\MVHub\\updates\\update.log)를 확인하세요.",
          ),
        });
        return;
      }
      try {
        const status = await getReleaseUpdateStatus();
        if (seq !== updatePollSeqRef.current) return;
        firstFailedAt = null;
        if (isReleaseUpdateRunning(status.state)) {
          setUpdateRun({ active: true, message: releaseUpdateMessage(status) });
          schedule();
          return;
        }
        setUpdateRun({
          active: false,
          message:
            status.state === "complete"
              ? t("{v} 업데이트가 완료됐습니다. 새 버전으로 다시 시작됩니다.").replace(
                  "{v}",
                  `v${item.version}`,
                )
              : releaseUpdateMessage(status) || t("업데이트 상태를 확인하세요."),
        });
      } catch {
        // 재시작 구간에는 서버가 잠시 응답하지 않는 게 정상 — 직전 문구를 유지하고 계속 확인한다.
        // 다만 무응답이 90초를 넘으면 멈춘 진행률 대신 정직한 대기 안내로 바꾼다(유령 75% 방지).
        if (seq !== updatePollSeqRef.current) return;
        if (firstFailedAt == null) firstFailedAt = Date.now();
        const warn = pollFailureMessage(firstFailedAt, Date.now());
        if (warn) setUpdateRun({ active: true, message: t(warn) });
        schedule();
      }
    };
    schedule();
  };

  const markAllRead = async () => {
    if (!unreadTotal || busy) return;
    setBusy(true);
    setError("");
    const hasUnreadUpdateNotices = releaseItems.some(
      (item) => item.kind === "announcement" && item.unread,
    );
    if (hasUnreadUpdateNotices) {
      try {
        releaseLoadSeqRef.current++; // 쓰기 시작 — 진행 중이던 조회 무효화
        await updateNoticeApi.seenAll();
        // 쓰기 완료 — 그사이 60초 폴링이 시작한 조회(새 세대)가 쓰기 전 값을 들고 뒤늦게 도착해
        // 읽음을 되돌릴 수 있다(코덱스 코드 리뷰 P2). 다시 무효화하고 서버 상태로 재조회.
        releaseLoadSeqRef.current++;
        loadReleaseItems();
      } catch {
        setError(t("업데이트 알림을 모두 읽음 처리하지 못했습니다."));
        setBusy(false);
        return;
      }
    }
    bellSeq.current++;
    setReleaseItems((current) =>
      markAllReleaseNotificationsRead(current, window.localStorage, window.sessionStorage),
    );
    const hasUnreadCommentItems = unreadComments > 0 || comments.some((item) => item.unread);
    if (hasUnreadCommentItems) {
      try {
        commentsLoadSeqRef.current += 1;
        setLoading(false);
        await api.markAllNotificationCommentsSeen();
        setComments((current) => markNotificationListRead(current));
        setUnreadComments(0);
        onChanged();
      } catch {
        setError(t("코멘트 알림을 모두 읽음 처리하지 못했습니다."));
      }
    }
    setBusy(false);
  };

  return (
    <div className="notification-center" ref={ref}>
      <button
        type="button"
        className={"top-ic-btn notification-bell" + (open ? " lit" : "")}
        onClick={openPanel}
        aria-label={unreadTotal ? `${t("알림 센터")} ${unreadTotal}` : t("알림 센터")}
        aria-expanded={open}
        title={t("알림 센터")}
      >
        <BellIcon />
        {unreadTotal > 0 && (
          <span className="notification-badge">{notificationBadgeText(unreadTotal)}</span>
        )}
      </button>

      {open && panelPos && createPortal(
        <section
          className="notification-panel"
          ref={panelRef}
          style={{ top: panelPos.top, right: panelPos.right }}
          aria-label={t("알림 센터")}
        >
          <header className="notification-head">
            {/* 카테고리 드롭다운 — 전체 알림 / 코멘트 / 시스템(업데이트) */}
            <div className="notification-cat">
              <button
                type="button"
                className={"notification-cat-btn" + (categoryOpen ? " on" : "")}
                aria-expanded={categoryOpen}
                onClick={() => setCategoryOpen((value) => !value)}
              >
                {t(NOTIFICATION_CATEGORY_LABELS[category])} <i aria-hidden="true">{categoryOpen ? "▴" : "▾"}</i>
              </button>
              {categoryOpen && (
                <div className="notification-cat-menu" role="menu">
                  {CATEGORY_ORDER.map((value) => (
                    <button
                      type="button"
                      key={value}
                      role="menuitemradio"
                      aria-checked={category === value}
                      onClick={() => {
                        setCategory(value);
                        setCategoryOpen(false);
                      }}
                    >
                      {t(NOTIFICATION_CATEGORY_LABELS[value])}
                      {category === value && <span aria-hidden="true">✓</span>}
                    </button>
                  ))}
                </div>
              )}
            </div>
            <button
              type="button"
              className="notification-read-all"
              disabled={!unreadTotal || busy}
              onClick={() => void markAllRead()}
            >
              {busy ? t("처리 중") : t("모두 읽음")}
            </button>
          </header>
          <div className="notification-tabs" role="tablist">
            <button className={tab === "all" ? "on" : ""} onClick={() => setTab("all")}>
              {t("전체")}
            </button>
            <button className={tab === "unread" ? "on" : ""} onClick={() => setTab("unread")}>
              {t("안읽음")} {unreadTotal}
            </button>
            <button className={tab === "read" ? "on" : ""} onClick={() => setTab("read")}>
              {t("읽음")}
            </button>
          </div>
          <div className="notification-list">
            {loading && !allItems.length ? (
              <div className="notification-empty">{t("알림을 불러오는 중")}</div>
            ) : visibleItems.length ? (
              visibleItems.map((item) => item.source === "comment" ? (
                <button
                  type="button"
                  key={`comment:${item.id}`}
                  className={"notification-item" + (item.unread ? " unread" : "")}
                  onClick={() => openComment(item)}
                >
                  <span className="notification-thumb">
                    {item.thumbnail_url && displayThumb(item.thumbnail_url, 96) ? (
                      <img
                        src={displayThumb(item.thumbnail_url, 96) || undefined}
                        alt=""
                        onLoad={showLoadedImg}
                        onError={hideBrokenImg}
                      />
                    ) : <span aria-hidden="true">▧</span>}
                  </span>
                  <span className="notification-copy">
                    <span className="notification-text">{item.text}</span>
                    <span className="notification-meta">
                      {item.author_name || t("팀원")} · {fmtWhen(item.created_at, dateLocale)}
                    </span>
                  </span>
                  {item.unread && <span className="notification-unread-dot" aria-label="안읽음" />}
                </button>
              ) : (
                <div key={item.id} className="notification-update-block">
                  <button
                    type="button"
                    className={"notification-item notification-update" + (item.unread ? " unread" : "")}
                    onClick={() => openRelease(item)}
                  >
                    <span className="notification-thumb notification-update-icon" aria-hidden="true">
                      {item.kind === "relocation" || item.kind === "moved" ? "⇄" : "↻"}
                    </span>
                    <span className="notification-copy">
                      <span className="notification-text">{releaseText(item)}</span>
                      <span className="notification-meta">
                        {t("시스템")} · {fmtWhen(item.created_at, dateLocale)}
                      </span>
                    </span>
                    {item.unread && <span className="notification-unread-dot" aria-label="안읽음" />}
                  </button>
                  {confirmUpdateId === item.id && (
                    <div className="notification-confirm" role="alertdialog" aria-label={t("알림 센터")}>
                      <span>
                        {/* 실제 호출은 판을 지정하지 않고 그때 공개된 판을 설치한다 — 공지 판이라고 말하지 않는다(Codex 2026-10-03). */}
                        {t("현재 공개된 판으로 설치합니다. 이 공지의 버전과 다르거나 현재보다 이전 판일 수 있습니다.")}
                      </span>
                      <span className="notification-confirm-actions">
                        <button type="button" className="yes" onClick={() => void runUpdate(item)}>
                          {t("예, 업데이트")}
                        </button>
                        <button type="button" onClick={() => setConfirmUpdateId(null)}>
                          {t("나중에")}
                        </button>
                      </span>
                    </div>
                  )}
                  {relocateRun?.id === item.id && (
                    <div className="notification-confirm notification-inline-status" role="status">
                      {relocateRun.busy && (
                        <span className="notification-progress-spin" aria-hidden="true" />
                      )}
                      <span>{relocateRun.message}</span>
                    </div>
                  )}
                </div>
              ))
            ) : (
              <div className="notification-empty">
                {tab === "unread"
                  ? t("새 알림이 없습니다.")
                  : tab === "read"
                    ? t("읽은 알림이 없습니다.")
                    : t("최근 알림이 없습니다.")}
              </div>
            )}
          </div>
          {hiddenUnreadComments > 0 && (
            <div className="notification-range-hint">
              {t("목록 범위 밖 미확인 코멘트 {n}개 · 모두 읽음으로 정리할 수 있습니다.").replace(
                "{n}",
                String(hiddenUnreadComments),
              )}
            </div>
          )}
          {updateRun && (
            <div className="notification-progress" role="status">
              {updateRun.active && <span className="notification-progress-spin" aria-hidden="true" />}
              {updateRun.message}
            </div>
          )}
          {error && <div className="notification-error" role="status">{error}</div>}
        </section>,
        document.body,
      )}
    </div>
  );
}

// 종 — 머리줄 캡슐의 끝 칸(Jay 2026-10-26 B안). 평소 선, 알림 창이 열린 동안 금색 투톤(꼭지·추 = 뒤판 색).
// 옮김값은 getBBox 로 잰 그림 가운데를 24 격자 한가운데(12, 12)로 맞춘 것(선 11.5 → 12 · 투톤 11.8 → 12).
function BellIcon() {
  const g = useId();
  return (
    <TopIcon
      line={
        <g transform="translate(0 0.5)">
          <path d="M18 8a6 6 0 0 0-12 0c0 7-3 7-3 9h18c0-2-3-2-3-9Z" />
          <path d="M10 21h4" />
        </g>
      }
      lit={
        <>
          <Grad id={g} top="#ffe59a" bottom="#f0b23a" y1={2.9} y2={18.6} />
          <g transform="translate(0 0.2)">
            <path d="M9.2 19.4h5.6a2.8 2.8 0 0 1-5.6 0Z" fill="#a8701a" />
            <rect x="10.6" y="1.4" width="2.8" height="2.6" rx="1.2" fill="#a8701a" />
            <path
              d="M12 2.9c-3.7 0-6.3 2.9-6.3 6.5v3.4c0 1.7-.7 3.1-2 4.1l-.3.3c-.6.5-.2 1.5.6 1.5h16c.8 0 1.2-1 .6-1.5l-.3-.3c-1.3-1-2-2.4-2-4.1V9.4c0-3.6-2.6-6.5-6.3-6.5Z"
              fill={`url(#${g})`}
            />
          </g>
        </>
      }
    />
  );
}
