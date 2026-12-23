// 완료 탭 — 완료 작업의 최종본(★)만 렌더 폴더 경로 구조 그대로 물리 저장.
// 프로젝트를 고르면 그 프로젝트의 렌더 폴더 연결 상태를 확인하고, 버튼으로 저장을 실행한다.
// 저장은 로컬 전용(이 PC 디스크). 이미 저장된 건 건너뛴다(멱등).
import { Fragment, useEffect, useLayoutEffect, useRef, useState } from "react";
import { MediaPreview } from "../MediaPreview";
import type { PreviewTarget } from "../../types";
import { EditFinalDialog } from "./EditFinalDialog";
import resolveIcon from "../../assets/davinci-resolve.png";
import { FolderTreeView } from "../common/FolderTreeView";
import { buildFolderCountTree, normalizeFolderPath, type FolderCountTreeNode } from "../../lib/folderTreeModel";
import { visibleProjectFolderRoots } from "../../lib/projectFolderTree";
import { useResolveUsageKeys } from "../../lib/resolveUsage";
import { useT } from "../../lib/i18n";
import { api } from "../../api";
import { fmtWhen } from "../../lib/format";
import { errorDetail, isHttpStatus } from "../../lib/http";
import { useModalFocus } from "../../lib/keyGate";
import { loadJSON, saveJSON } from "../../lib/storage";
import { STORAGE_KEYS } from "../../lib/storageKeys";
import { useEscapeClose } from "../../lib/useEscapeClose";
import { referenceMediaTypeFromName } from "../../lib/media";
import { reconcileArrayState, reconcileValueState } from "../../lib/stateReconciliation";
import {
  manageApi,
  type EditResult,
  type SaveFinalsCompare,
  type SaveFinalsKind,
  type SaveFinalsProgress,
  type SaveFinalsResult,
  type SaveFinalsStatus,
  type SaveFinalsTarget,
} from "../../lib/manageApi";

type TargetFilter = "all" | SaveFinalsKind | "resolve" | "new" | "saved" | "missing" | "bad";
type ExportRow = SaveFinalsTarget & { cut: string; historyPath?: string };
type ExportOutcome = {
  pid: string;
  projectName: string;
  result?: SaveFinalsResult;
  editResults?: EditResult[];
  error?: string;
};
const stateOf = (t: SaveFinalsTarget) =>
  t.reason ? "bad" : t.missing ? "missing" : t.saved ? (t.exists === null ? "unknown" : "saved") : "new";
const stateLabel = { bad: "저장 불가", missing: "파일 없음", saved: "이미 저장", new: "새로 저장", unknown: "확인 못 함" };
const stateClass = { bad: "bad", missing: "gone", saved: "done", new: "new", unknown: "unknown" };
const MEDIA_LABEL = { image: "이미지", video: "영상", audio: "소리" } as const;
// 번호 이름(e020_c0010_share_001)은 저장하는 순간에 정해진다 — 그 전에는 이름이 비어 온다.
const NAME_PENDING = "저장할 때 정해짐";

// 비교 = 마주 도는 두 화살표 · 미러 = 굵은 오른쪽 화살표 · 업데이트 = 꺾쇠(Jay 지정 2026-09-21).
const ICON = { viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", strokeLinecap: "round" as const, strokeLinejoin: "round" as const, "aria-hidden": true };
const CompareIcon = () => (
  <svg {...ICON} strokeWidth={2.5}>
    <path d="M4 11V9a2 2 0 0 1 2-2h12" />
    <path d="M15 3.5 18.5 7 15 10.5" />
    <path d="M20 13v2a2 2 0 0 1-2 2H6" />
    <path d="M9 13.5 5.5 17 9 20.5" />
  </svg>
);
const MirrorIcon = () => (
  <svg {...ICON}>
    <path d="M3.5 9.5h9v-4l8 6.5-8 6.5v-4h-9z" fill="currentColor" stroke="none" />
  </svg>
);
const UpdateIcon = () => (
  <svg {...ICON} strokeWidth={2.8}>
    <path d="M8.5 4.5 16 12l-7.5 7.5" />
  </svg>
);

export function ExportView({ reloadSignal = 0, teamSignal = 0, workspaceId = "", accountVerified = true }: {
  reloadSignal?: number; teamSignal?: number; workspaceId?: string; accountVerified?: boolean;
}) {
  const tr = useT();
  const usage = useResolveUsageKeys();
  const canOpenFolder = ["localhost", "127.0.0.1", "[::1]"].includes(window.location.hostname);
  const [preview, setPreview] = useState<PreviewTarget | null>(null);
  const openRequest = useRef(0);
  const [folder, setFolder] = useState("");
  const [disk, setDisk] = useState<FolderCountTreeNode[]>([]);
  const [expanded, setExpanded] = useState(new Set<string>());
  const [sort, setSort] = useState({ column: 1, direction: 1, explicit: false });
  const [editing, setEditing] = useState(false);
  const [projects, setProjects] = useState<{ pid: string; name: string; workspaceId?: string | null }[]>([]);
  const [pid, setPid] = useState("");
  const pickedWorkspace = useRef(workspaceId);
  // 상태는 **어느 프로젝트의 것인지**와 함께 든다 — 프로젝트를 바꾸면 새 상태가 올 때까지 앞 프로젝트의 렌더 폴더·대상·건수가 남아,
  //  확인 창은 앞 프로젝트의 건수로 묻고 저장은 새 프로젝트로 나갔다(조작 규칙 46). 지금 프로젝트의 것이 아니면 없는 것으로 본다.
  const [loaded, setLoaded] = useState<{ pid: string; status: SaveFinalsStatus } | null>(null);
  const [busy, setBusy] = useState(false);
  const [outcome, setOutcome] = useState<ExportOutcome | null>(null);
  const [err, setErr] = useState<string | null>(null);
  // 비교 결과 — 미러·업데이트는 이것이 있을 때만 켜진다. 프로젝트를 바꾸거나 저장·새로고침으로 상태가 달라지면 버린다(낡은 비교로 실행 금지).
  const [compare, setCompare] = useState<SaveFinalsCompare | null>(null);
  const [comparing, setComparing] = useState(false);
  const [filter, setFilter] = useState<TargetFilter>("all"); // 저장 대상 표의 거르기 단추
  // 저장 진행률 — 공유본이 수백 건이라 끝날 때까지 아무것도 안 보이면 멈춘 것과 구별되지 않는다.
  const [progress, setProgress] = useState<SaveFinalsProgress | null>(null);
  // 취소를 보낸 실행(run) — '멈추는 중'은 **그 실행이 도는 동안만**이다. 참/거짓으로 두면 한 번 취소한 뒤로 풀리지 않아, 다음 저장의 취소
  //  단추가 처음부터 '멈추는 중…'으로 잠겨 있었다(조작 규칙 50, Codex 코드 리뷰).
  const [cancelRun, setCancelRun] = useState<number | null>(null);
  const progressRunningRef = useRef(false);
  const [pollTick, setPollTick] = useState(0); // 조회 결과가 '돌고 있음'이면 폴링을 이어간다
  // 확인 창 — 단추 다섯 개 모두 '~하시겠습니까? 예/아니오'를 거친다(Jay 2026-09-21). many = 미러에서 정리가 남는 것보다 많다는 서버의 재확인 요청.
  const [ask, setAsk] = useState<null | { action: SaveFinalsKind | "compare" | "update" | "mirror"; many?: boolean }>(null);
  // 확인 창(화면을 덮는다)이 떠 있는 동안 초점은 그 안에 — Tab 이 뒤의 저장 단추로 나가 Enter 가 그것을 누르지 않게(lib/keyGate '모달의 초점').
  //  두 확인 창(예/아니오 · 미러)은 한 번에 하나만 뜬다.
  const askRef = useRef<HTMLDivElement>(null);
  const askOpen = !!ask && (ask.action !== "mirror" || !!compare); // 확인 창이 실제로 그려지는 조건(아래 두 창)
  const askMany = askOpen && !!ask?.many;
  useModalFocus(askRef, askOpen);
  // Esc = '아니오'. 겹이라 떠 있는 동안 뒤 화면의 단축키도 쉰다 — 전엔 겹이 아니어서 Esc 로 닫히지 않았다.
  useEscapeClose(() => setAsk(null), askOpen);
  const compareRequestRef = useRef(0);
  const dropCompare = () => {
    compareRequestRef.current += 1;
    setCompare(null);
    setComparing(false);
    setAsk(null);
  };
  const busyRef = useRef(busy);
  busyRef.current = busy;
  const pidRef = useRef(pid);
  const seenReloadSignalRef = useRef({ reloadSignal, teamSignal });
  const statusRequestRef = useRef(0);
  pidRef.current = pid;
  const outcomeProject = { pid, projectName: projects.find(p => p.pid === pid)?.name || pid };
  // 계정·연결 변경은 ManageWindow의 key로 화면이 내려간다. 이전 요청은 다음 단계로 넘어가지 않는다.
  const editActive = useRef(false);
  useLayoutEffect(() => {
    editActive.current = accountVerified;
    return () => { editActive.current = false; };
  }, [accountVerified]);
  const previousResultLabel = outcome && outcome.pid !== pid
    ? tr("{project} 작업 결과").replace("{project}", () => outcome.projectName)
    : undefined;
  const { result, editResults, error: outcomeError } = outcome ?? {};

  const projectRequest = useRef(0);
  const loadProjects = () => {
    const id = ++projectRequest.current;
    api
      .projects("team")
      .then((r) => {
        if (id !== projectRequest.current) return;
        const ps = r.projects.map((p) => ({ pid: p.id, name: p.name, workspaceId: p.workspace_id }));
        setProjects((previous) => reconcileArrayState(previous, ps));
      })
      .catch((e) => { if (id === projectRequest.current) setErr(String(e?.message || e)); });
  };

  useEffect(() => {
    loadProjects();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const loadStatus = (p: string) => {
    const requestId = ++statusRequestRef.current;
    if (!p) {
      setLoaded(null);
      return;
    }
    manageApi
      .saveFinalsStatus(p)
      .then((next) => {
        if (statusRequestRef.current === requestId && pidRef.current === p) {
          setLoaded((previous) => {
            if (previous?.pid !== p) return { pid: p, status: next };
            const status = reconcileValueState(previous.status, next);
            return status === previous.status ? previous : { pid: p, status }; // 같은 값이면 다시 그리지 않는다
          });
        }
      })
      .catch((e) => {
        if (statusRequestRef.current === requestId && pidRef.current === p) {
          setLoaded(null);
          setErr(String(e?.message || e));
        }
      });
  };

  useEffect(() => {
    let active = true;
    if (pid) api.projectFolder(pid).then(state => {
      if (active) setDisk(state.tree && !state.error ? visibleProjectFolderRoots(state.tree) : []);
    }).catch(() => { if (active) setDisk([]); });
    return () => { active = false; };
  }, [pid, reloadSignal]);

  useEffect(() => {
    openRequest.current++;
    setPreview(null);
    setFolder("");
    setSort({ column: 1, direction: 1, explicit: false });
    setDisk([]);
    setExpanded(new Set());
    setEditing(false);
    setProgress(null);
    setErr(null);
    setFilter("all"); // 앞 프로젝트에서 고른 거르기가 남아 새 프로젝트의 표가 비어 보이지 않게
    dropCompare();
    loadStatus(pid);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pid]);

  useEffect(() => {
    const previous = seenReloadSignalRef.current;
    if (previous.reloadSignal === reloadSignal && previous.teamSignal === teamSignal) return;
    if ((askMany || busy) && previous.reloadSignal !== reloadSignal) return; // 미러의 답·재확인이 끝난 뒤에 갱신한다
    seenReloadSignalRef.current = { reloadSignal, teamSignal };
    if (previous.reloadSignal !== reloadSignal) {
      dropCompare();
      loadProjects();
    }
    loadStatus(pidRef.current);
  }, [askMany, busy, reloadSignal, teamSignal]);

  const status = loaded?.pid === pid ? loaded.status : null;
  const renderPath = status?.render_path || "";
  const allTargets = status?.targets ?? [];
  const folderPrefix = folder ? folder + " " : "";
  const folderCounts: Record<string, number> = Object.create(null);
  const targets = allTargets.filter(item => {
    const path = normalizeFolderPath(item.folder_path);
    folderCounts[path] = (folderCounts[path] ?? 0) + 1;
    return !folder || path === folder || path.startsWith(folder + "/");
  });
  const tree = buildFolderCountTree(disk, folderCounts);
  const selectFolder = (path: string) => {
    if (busy || folder === path) return;
    setAsk(null);
    setEditing(false);
    if (outcome?.pid === pid && outcome.editResults) setOutcome(null);
    setFilter("all");
    openRequest.current++;
    setFolder(path);
    setExpanded(previous => new Set(previous).add(path));
  };
  const serverOutdated = !!status?.server_outdated; // 구서버 — 대상 판정 불가(0건과 구별)
  // 종류별 건수 — final=최종(★) · shared=공유 중이지만 최종은 아닌 것(컷 폴더의 shared/ 에 저장된다). 구백엔드는 kind 가 없다(= final).
  const kindOf = (t: { kind?: SaveFinalsKind }) => t.kind ?? "final";
  const count = (rows: SaveFinalsTarget[], kind: SaveFinalsKind, saved = false) =>
    rows.filter(t => kindOf(t) === kind && !t.reason && (saved ? stateOf(t) === "saved" : !t.saved || t.missing)).length;
  const pending = { final: count(targets, "final"), shared: count(targets, "shared") };
  const projectPending = { final: count(allTargets, "final"), shared: count(allTargets, "shared") };
  const alreadySaved = { final: count(allTargets, "final", true), shared: count(allTargets, "shared", true) };
  const sharedSupported = status?.shared_supported === true; // 서버가 된다고 한 때만 켠다 — 구버전·조회 실패면 공유 저장만 꺼진다
  const blocked = allTargets.filter((t) => t.reason); // 저장 불가(사유 있음)
  // 렌더 폴더 미연결은 위 판에 이미 크게 나온다 — 대상 수백 줄에 같은 글을 되풀이하지 않는다(개별 사유는 그대로 보인다).
  const RENDER_UNLINKED = "렌더 폴더 미연결";
  const commonReason = blocked.length > 0 && blocked.every((t) => t.reason === blocked[0].reason) ? blocked[0].reason : null;
  const targetIds = new Set(allTargets.map(t => t.gen_id));
  const historyAvailable = !folder && !serverOutdated && status?.shared_supported !== false
    && !status?.login_required && status?.edit_error !== "공유 서버 로그인이 필요합니다";
  const historyRemaining = historyAvailable ? status?.history_remaining ?? 0 : 0;
  const past: ExportRow[] = (historyAvailable ? status?.history ?? [] : []).filter(h => !targetIds.has(h.gen_id)).map(h => {
    const parts = h.dest_path.split(/[\\/]/);
    const filename = parts.pop() || "";
    if (parts[parts.length - 1]?.toLowerCase() === "shared") parts.pop();
    return {
      gen_id: h.gen_id, filename, historyPath: h.dest_path, cut: parts.pop() || "", folder_path: null,
      saved: true, saved_at: h.exported_at, exists: h.exists ?? null, missing: h.exists === false, reason: null,
    };
  });
  const rowCount = targets.length + past.length;
  // 저장이 돌고 있다 — 이 화면이 시작한 것(busy)만이 아니라 **서버가 지금 돌리고 있는 것**(progress.running)도 친다. 저장을 시작하고 다른 관리
  //  탭에 다녀오면 이 화면은 새로 올라와 busy 가 꺼져 있다: 진행률·취소 단추가 사라지고 저장 단추가 켜져, 같은 저장을 한 번 더 줄 세울 수 있었다
  //  (조작 규칙 50). 다른 창에서 시작한 저장도 같다.
  const working = busy || !!progress?.running;
  useEffect(() => {
    if (working || comparing || editing || askMany) return; // 서버가 다시 물은 미러는 답할 때까지 기다린다
    const changed = pickedWorkspace.current !== workspaceId;
    pickedWorkspace.current = workspaceId;
    const wanted = [
      changed ? undefined : pid,
      loadJSON<Record<string, string>>(STORAGE_KEYS.manageExportProject)?.[workspaceId],
      projects.find((p) => workspaceId && p.workspaceId === workspaceId)?.pid,
      projects[0]?.pid,
    ];
    const next = wanted.find((id) => projects.some((p) => p.pid === id)) ?? "";
    if (next !== pid) {
      if (!changed) setOutcome(null);
      setPid(next);
    }
  }, [askMany, comparing, editing, pid, projects, working, workspaceId]);
  const cancelling = cancelRun !== null && !!progress?.running && progress.run === cancelRun;
  const ready = accountVerified && !!pid && !!status && !serverOutdated && !working;
  const canExport = ready && !!renderPath && !status?.error;
  const canManage = canExport && (status?.permissions?.manage ?? true);
  const canFinal = canExport && (status?.permissions?.final ?? true);
  const canEdit = canFinal && !!status?.edit_supported && !!status.permissions?.edit;
  const displayKind = (item: SaveFinalsTarget) =>
    kindOf(item) === "final" ? "final" : usage.has(JSON.stringify([pid, item.job_id || item.gen_id])) ? "resolve" : "shared";
  const resultLabels = { changed: "최종 지정", skipped: "건너뜀", failed: "실패", unknown: "결과 확인 필요", not_run: "실행 안 함" };
  const kindLabel = { final: tr("최종"), resolve: tr("다빈치"), shared: tr("공유") };

  // 저장 대상 표 — 거르기 단추 하나만 켜지고, 줄은 씬(폴더의 앞부분)별로 묶는다. 컷 = 폴더의 마지막 마디.
  const missingPast = past.filter(t => t.missing);
  const FILTERS: { key: TargetFilter; label: string; count: number }[] = [
    { key: "all", label: tr("전체"), count: rowCount },
    ...(["shared", "resolve", "final"] as const).map(key => ({
      key, label: kindLabel[key], count: targets.filter(item => displayKind(item) === key).length,
    })),
    ...(["new", "saved", "missing", "bad"] as const).map(key => ({
      key, label: tr(stateLabel[key]),
      count: targets.filter(t => stateOf(t) === key).length + (key === "missing" ? missingPast.length : 0),
    })),
  ];
  const groups = new Map<string, ExportRow[]>();
  for (const t of targets) {
    if (filter !== "all" && filter !== displayKind(t) && filter !== stateOf(t)) continue;
    const path = normalizeFolderPath(t.folder_path);
    const parts = path.split("/").filter(Boolean);
    const name = parts.pop() ?? "";
    const cut = folder || sort.explicit ? (folder && path !== folder ? path.slice(folder.length + 1) : path) : name;
    const scene = folder || sort.explicit ? "" : parts.join("/") || tr(cut ? "(최상위)" : "폴더 없음");
    if (!groups.has(scene)) groups.set(scene, []);
    groups.get(scene)!.push({ ...t, cut });
  }
  const columns = ["구분", "컷", "파일 이름", "종류", "상태", "저장한 때"];
  const sortValue = (item: ExportRow) =>
    [kindLabel[displayKind(item)], item.cut, item.filename, referenceMediaTypeFromName(item.filename) ?? item.media_type,
      stateOf(item), item.saved_at][sort.column] || "";
  const sceneGroups = [...groups.entries()]
    .sort(([a], [b]) => a.localeCompare(b, undefined, { numeric: true }))
    .map(([scene, rows]) => [scene, rows.sort((a, b) => sort.direction * sortValue(a).localeCompare(sortValue(b), undefined, { numeric: true }))] as const);

  const pastRows = filter === "all" ? past : filter === "missing" ? missingPast : [];
  if (pastRows.length) sceneGroups.push([tr("지난 저장 기록"), pastRows]);

  const openPreview = async (row: ExportRow) => {
    const id = ++openRequest.current;
    setErr(null);
    try {
      const batch = await api.getGenerationsBatch([row.gen_id], undefined, { authority: "team" });
      if (id !== openRequest.current || pidRef.current !== pid) return;
      const gen = batch.items[row.gen_id];
      const asset = gen?.assets?.[0];
      if (!asset?.file_path || (gen.project_id && gen.project_id !== pid)) {
        setErr(tr("원본을 불러올 수 없습니다"));
        return;
      }
      setPreview({ url: asset.file_path, type: asset.type, name: row.filename || row.cut || "—" });
    } catch {
      if (id === openRequest.current && pidRef.current === pid) setErr(tr("원본을 불러올 수 없습니다"));
    }
  };

  const reveal = async (genId: string) => {
    if (!accountVerified) return;
    const id = ++openRequest.current;
    setErr(null);
    try {
      await manageApi.revealSavedFinal(pid, genId);
    } catch (error) {
      if (id === openRequest.current && pidRef.current === pid) setErr(tr(errorDetail(error)));
    }
  };

  // 저장이 도는 동안에만 물어본다. 구서버·권한 없음이면 조용히 접는다(진행률은 부가 정보다).
  useEffect(() => {
    if (!pid) {
      setProgress(null);
      return;
    }
    let alive = true;
    const tick = () => {
      manageApi
        .saveFinalsProgress(pid)
        .then((r) => {
          if (!alive) return;
          setProgress(r.progress);
          const running = !!r.progress && r.progress.running;
          if (running !== progressRunningRef.current) {
            const finished = progressRunningRef.current && !running;
            progressRunningRef.current = running;
            setPollTick((n) => n + 1); // 폴링을 켜고 끈다
            // 이 화면이 시작하지 않은 저장(떠났다 돌아온 화면·다른 창)이 끝났다 — 대상·이력을 다시 읽는다. 이 화면이 시작한 것은 onSave 가 읽는다.
            if (finished && !busyRef.current) loadStatus(pid);
          }
        })
        .catch(() => {
          if (!alive) return;
          setProgress(null); // 구서버·권한 없음 — 진행률은 부가 정보라 조용히 접는다
          progressRunningRef.current = false;
        });
    };
    tick();
    // 저장 중이 아니어도 프로젝트를 고르면 한 번은 본다 — 창을 닫았다 열어도 '지난 저장' 결과가 보이고,
    // 다른 창에서 도는 저장도 잡힌다. 계속 묻는 것은 실제로 도는 동안만.
    const timer = busy || progressRunningRef.current ? window.setInterval(tick, 1000) : 0;
    return () => {
      alive = false;
      if (timer) window.clearInterval(timer);
    };
  }, [busy, pid, pollTick]);

  const onCancel = async () => {
    if (!progress || !progress.running || cancelling) return;
    setCancelRun(progress.run);
    try {
      const r = await manageApi.saveFinalsCancel(pid, progress.run);
      if (!r.ok) setCancelRun(null); // 이미 끝났거나 다른 저장이다 — 단추를 '멈추는 중'으로 붙잡아 두지 않는다
    } catch (reason) {
      setCancelRun(null); // 실패하면 다시 누를 수 있게(저장은 계속 돈다)
      // 알린다(조작 규칙 41) — 전엔 단추만 돌아와, 멈춘 것인지 못 멈춘 것인지 알 수 없었다
      setErr(`저장을 멈추지 못했습니다 — 저장은 계속 돌고 있습니다. 다시 눌러 주세요. ${errorDetail(reason)}`);
    }
  };

  const onCompare = async () => {
    if (!canManage || comparing) return;
    const requestId = ++compareRequestRef.current;
    setComparing(true);
    setErr(null);
    setOutcome(null);
    try {
      const next = await manageApi.saveFinalsCompare(pid);
      if (compareRequestRef.current === requestId) setCompare(next);
    } catch (e: any) {
      if (compareRequestRef.current === requestId) setOutcome({ ...outcomeProject, error: String(e?.message || e) });
    } finally {
      if (compareRequestRef.current === requestId) setComparing(false);
    }
  };

  // 미러 — 확인 창에서 본 목록을 그대로 보낸다. 서버는 그 목록과 '지금 다시 훑은 결과'의 교집합만 격리 폴더로 옮긴다.
  const onMirror = async (allowMany: boolean) => {
    if (!canManage || !compare) return;
    const confirm = compare.extra.map((item) => ({ folder_path: item.folder_path, filename: item.filename }));
    const startedPid = pid;
    setAsk(null);
    setBusy(true);
    setOutcome(null);
    setErr(null);
    try {
      const r = await manageApi.saveFinalsMirror(startedPid, confirm, allowMany);
      if (pidRef.current !== startedPid) return;
      dropCompare();
      setOutcome({ ...outcomeProject, result: r });
      loadStatus(startedPid);
    } catch (e: any) {
      if (pidRef.current !== startedPid) return;
      if (isHttpStatus(e, 409) && !allowMany && String(e?.message || "").includes("정리할 파일")) setAsk({ action: "mirror", many: true });
      else {
        dropCompare();
        setOutcome({ ...outcomeProject, error: String(e?.message || e) });
      }
    } finally {
      setBusy(false);
    }
  };

  const onSave = async (kind: SaveFinalsKind | "all", edit?: { results: EditResult[]; session?: string }) => {
    if (!(kind === "final" ? canFinal : canManage)) return;
    const startedPid = pid;
    const current = () => pidRef.current === startedPid && (!edit || editActive.current);
    const summary = { ...outcomeProject, editResults: edit?.results };
    const keys = edit?.results.filter(r => r.status === "changed").map(r => r.key);
    dropCompare(); // 저장하면 폴더가 달라진다 — 다시 비교해야 미러·업데이트가 켜진다
    setOutcome(edit ? summary : null);
    setErr(null);
    if (keys && !keys.length) {
      loadStatus(startedPid);
      return;
    }
    setBusy(true);
    try {
      // 옛 로컬 허브는 목록을 무시하고 폴더 전체를 저장할 수 있다.
      if (keys && !edit?.session) throw new Error(tr("허브를 업데이트한 뒤 다시 저장하세요"));
      const r = keys && edit?.session
        ? await manageApi.saveFinals(startedPid, folder || undefined, "final", { keys, edit_session: edit.session })
        : await manageApi.saveFinals(startedPid, kind === "all" ? undefined : folder || undefined, kind);
      if (current()) {
        setOutcome({ ...summary, result: r });
        loadStatus(startedPid);
      }
    } catch (e) {
      if (current()) {
        setOutcome({ ...summary, error: edit ? errorDetail(e) : String(e instanceof Error ? e.message : e) });
        if (edit) loadStatus(startedPid); // 파일 저장이 실패해도 최종 지정은 남는다.
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="manage-dash export-root">
      <header className="manage-head">
        <div>
          <h1>완료본 저장</h1>
          <p className="export-desc">
            공유·최종 상태의 생성물을 렌더 폴더의 경로 구조(예: <code>ep001/c0010</code>) 그대로 저장합니다.
            공유본은 그 컷 폴더 안의 <code>shared</code> 폴더에 들어갑니다.
          </p>
        </div>
      </header>

      {preview && (
        <div onErrorCapture={() => { setPreview(null); setErr(tr("원본을 불러올 수 없습니다")); }}>
          <MediaPreview target={preview} onClose={() => setPreview(null)} localHub={false} />
        </div>
      )}
      <div className="export-cols">
        <div className="export-card">
          <div className="export-fields">
            <label className="export-target">
              <span className="export-target-label">프로젝트</span>
              <select
                className="manage-proj-select"
                value={pid}
                disabled={busy}
                onChange={(e) => {
                  if (e.target.value !== pid) setOutcome(null);
                  setPid(e.target.value);
                  saveJSON(STORAGE_KEYS.manageExportProject, { ...loadJSON<Record<string, string>>(STORAGE_KEYS.manageExportProject), [workspaceId]: e.target.value });
                }}
              >
                {!projects.length && <option value="">(프로젝트 없음)</option>}
                {projects.map((p) => (
                  <option key={p.pid} value={p.pid}>
                    {p.name}
                  </option>
                ))}
              </select>
            </label>

            <div className="export-target">
              <span className="export-target-label">저장 위치 (렌더 폴더)</span>
              {status?.error ? (
                <span className="export-target-err">⚠ {tr(status.error)}</span>
              ) : renderPath ? (
                <code className="export-target-path">{renderPath}</code>
              ) : pid && !status && !err ? (
                // 아직 받지 못한 것은 '연결되지 않았다'가 아니다 — 프로젝트를 바꿀 때마다 아래 안내가 번쩍이지 않게(조작 규칙 46)
                <span className="export-target-label">불러오는 중</span>
              ) : (
                <span className="export-target-err">
                  렌더 폴더가 연결되지 않았습니다. 관리자 창에서 프로젝트 폴더를 먼저 연결하세요.
                </span>
              )}
            </div>
          </div>

          {serverOutdated && (
            <div className="export-err">
              ⚠ 공유 서버 업데이트가 필요합니다 — 서버가 완료본 저장 대상 조회를 지원하지 않는
              구버전입니다. 서버를 먼저 업데이트한 뒤 다시 시도하세요.
            </div>
          )}

          <div className="export-hint">{tr("아래 개수와 비교·미러·업데이트는 프로젝트 전체 기준입니다")}</div>
          <div className="export-counts">
            <div className="kind-final">
              <span className="export-kind-label">★ 최종</span>
              <b className={projectPending.final ? "new" : "zero"}>{projectPending.final}</b>
              <span>{tr("새로 저장")}</span>
              <b className={alreadySaved.final ? "" : "zero"}>{alreadySaved.final}</b>
              <span>{tr("이미 저장")}</span>
            </div>
            <div className="kind-shared">
              <span className="export-kind-label">공유</span>
              <b className={projectPending.shared ? "new" : "zero"}>{projectPending.shared}</b>
              <span>{tr("새로 저장")}</span>
              <b className={alreadySaved.shared ? "" : "zero"}>{alreadySaved.shared}</b>
              <span>{tr("이미 저장")}</span>
            </div>
            <div>
              <span className="export-kind-label">{tr("저장 불가")}</span>
              <b className={blocked.length ? "bad" : "zero"}>{blocked.length}</b>
              <span>{commonReason ?? "원본 없음 등"}</span>
            </div>
          </div>

          <div className="export-act">
            <button
              className="export-btn"
              disabled={!canManage || !sharedSupported || pending.shared === 0}
              onClick={() => setAsk({ action: "shared" })}
              title={
                sharedSupported
                  ? "공유 중인 것(최종 제외) 중 폴더에 없는 것만 저장 — 컷 폴더의 shared 폴더로"
                  : status?.shared_error
                    ? `공유 목록을 읽지 못했습니다 — ${status.shared_error}`
                    : "공유 서버 업데이트 뒤 쓸 수 있습니다"
              }
            >
              {folderPrefix}{tr("공유 저장")} ({pending.shared})
            </button>
            <button type="button" className="export-ghost-btn export-edit-btn" disabled={!canEdit}
              onClick={() => { setEditing(true); setErr(null); setOutcome(null); }}>
              <img src={resolveIcon} alt="" />{folderPrefix}{tr("편집 저장")}
            </button>
            <button
              className="export-btn export-btn-final"
              disabled={!canFinal || pending.final === 0}
              onClick={() => setAsk({ action: "final" })}
              title="최종(★)인 것 중 폴더에 없는 것만 저장"
            >
              {folderPrefix}{tr("최종 저장")} ({pending.final})
            </button>
            <span className="export-act-sep" />
            <button
              type="button"
              className={"export-icon-btn" + (compare ? " on" : "")}
              disabled={!canManage || comparing}
              onClick={() => setAsk({ action: "compare" })}
              title="비교 — 프로그램에 있는 것(공유+최종)과 렌더 폴더를 견준다. 읽기만 한다"
              aria-label="비교"
              aria-pressed={!!compare}
            >
              <CompareIcon />
            </button>
            <button
              type="button"
              className="export-ghost-btn danger"
              disabled={!canManage || !compare || !compare.shared_supported || compare.to_add.length + compare.extra.length === 0}
              onClick={() => setAsk({ action: "mirror" })}
              title={
                !compare
                  ? "비교를 먼저 실행하세요"
                  : compare.shared_supported
                    ? "폴더를 프로그램과 똑같이 맞춘다 — 없는 것은 저장하고, 폴더에만 남은 우리 파일은 격리 폴더로 옮긴다"
                    : "공유 서버 업데이트 뒤 쓸 수 있습니다(공유 목록을 모르는 채로는 정리하지 않습니다)"
              }
            >
              <MirrorIcon />
              미러{compare ? ` (+${compare.to_add.length} · −${compare.extra.length})` : ""}
            </button>
            <button
              type="button"
              className="export-ghost-btn"
              disabled={!canManage || !compare || compare.to_add.length === 0}
              onClick={() => setAsk({ action: "update" })}
              title={compare ? "새로 저장할 것만 올린다(공유+최종)" : "비교를 먼저 실행하세요"}
            >
              <UpdateIcon />
              업데이트{compare ? ` (+${compare.to_add.length})` : ""}
            </button>
            <span className="export-hint export-hint-two">
              <b>미러</b> - 실시간 동기화 (삭제 및 변경 가능)
              <br />
              <b>업데이트</b> - 추가분 누적 동기화
            </span>
          </div>
          {status && !status.edit_supported && !serverOutdated &&
            <div className="export-hint">{tr(status.edit_error || "공유 서버 업데이트가 필요합니다")}</div>}
          <span className="export-hint export-progress">
            {working && progress && progress.total > 0 ? (
              <>
                <b>
                  {progress.done} / {progress.total}
                </b>{" "}
                처리 중{progress.cancelled ? " — 멈추는 중(받던 파일 하나는 마칩니다)" : ""}
                {progress.running && !progress.cancelled && (
                  <button type="button" className="export-ghost-btn export-cancel" disabled={cancelling} onClick={onCancel}>
                    {cancelling ? "멈추는 중" : "취소"}
                  </button>
                )}
              </>
            ) : working ? (
              "저장 중"
            ) : progress && !progress.running && progress.done > 0 ? (
              `지난 저장: ${progress.done}건 처리${progress.cancelled ? "하고 멈춤" : " 완료"}`
            ) : comparing ? (
              "비교하는 중"
            ) : (
              "이미 저장된 파일은 건너뜁니다."
            )}
          </span>

          {err && <div className="export-err" role="alert">{tr("실패")}: {err}</div>}

          {outcome && <section aria-label={previousResultLabel}>
            {previousResultLabel && <div className="export-result-line">
              <strong>{previousResultLabel}</strong>{" "}
              <button type="button" className="export-ghost-btn" onClick={() => setOutcome(null)}>{tr("닫기")}</button>
            </div>}
            {outcomeError && <div className="export-err" role="alert">{tr("실패")}: {outcomeError}</div>}
            {editResults && <div className="export-result" role="status">
              {(Object.keys(resultLabels) as EditResult["status"][]).map((state, index) =>
                <span key={state}>{index > 0 && " · "}{tr(resultLabels[state])} {editResults.filter(r => r.status === state).length}</span>)}
              {editResults.some(r => r.status !== "changed") && editResults.map(r =>
                <div key={r.key}>{r.filename || r.key} — {tr(resultLabels[r.status])}</div>)}
            </div>}
            {result && (
              <div className="export-result">
                <div className="export-result-line">
                  {result.cancelled && <b className="export-cancelled">취소됨 — </b>}
                  저장 <b>{result.saved}</b> · 건너뜀 <b>{result.skipped}</b>
                  {result.moved ? (
                    <>
                      {" "}
                      · 정리 <b>{result.moved.length}</b>
                    </>
                  ) : null}
                  {(editResults || result.errors.length > 0) && (
                    <>
                      {" "}
                      · 오류 <b>{result.errors.length}</b>
                    </>
                  )}
                </div>
                {result.quarantine ? (
                  <div className="export-hint">
                    정리한 파일은 지우지 않고 렌더 폴더의 <code>{result.quarantine}</code> 로 옮겼습니다. 되돌리려면 제자리로 옮기면 됩니다.
                  </div>
                ) : null}
                {result.skipped_recent ? (
                  <div className="export-hint">방금 쓰인 파일 {result.skipped_recent}개는 옮기지 않았습니다(다른 PC 가 저장 중일 수 있어 10분 뒤에 다시 정리됩니다).</div>
                ) : null}
                {result.errors.length > 0 && (
                  <ul className="export-err-list">
                    {result.errors.map((e, i) => (
                      <li key={i}>
                        <code>{e.gen_id.slice(0, 8)}</code> — {e.reason}
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            )}
            {editResults && outcomeError && <div className="export-result-line">
              {tr("저장 확인 불가 · 건너뜀 확인 불가 · 요청 오류 1")}
            </div>}
            {editResults && (outcomeError || result?.cancelled || !!result?.errors.length) &&
              <div className="export-hint">{tr("남은 파일은 최종 저장으로 다시 저장할 수 있습니다.")}</div>}
          </section>}
        </div>

        {editing && <EditFinalDialog key={JSON.stringify([pid, folder])} pid={pid} folder={folder} canSave={canEdit}
          onClose={() => setEditing(false)} onSaved={(results, session) => {
            setEditing(false);
            if (pidRef.current === pid && editActive.current) void onSave("final", { results, session });
          }} />}

        {ask && ask.action !== "mirror" && (
          <div ref={askRef} className="export-modal" role="dialog" aria-modal="true" aria-label="확인">
            <div className="export-modal-box">
              <h3>
                {(ask.action === "shared" || ask.action === "final") && folderPrefix}
                {ask.action === "shared"
                  ? `공유본 ${pending.shared}개를 저장하시겠습니까?`
                  : ask.action === "final"
                    ? `최종본 ${pending.final}개를 저장하시겠습니까?`
                    : ask.action === "compare"
                      ? "프로그램과 렌더 폴더를 비교하시겠습니까?"
                      : `새로 추가된 ${compare?.to_add.length ?? 0}개를 올리시겠습니까?`}
              </h3>
              <p>
                {ask.action === "shared"
                  ? "공유 중인 것(최종 제외) 가운데 폴더에 없는 것만 컷 폴더의 shared 폴더에 저장합니다."
                  : ask.action === "final"
                    ? "최종(★)인 것 가운데 폴더에 없는 것만 저장합니다."
                    : ask.action === "compare"
                      ? "폴더의 파일은 바꾸지 않고 읽기만 합니다. 파일이 많으면 조금 걸릴 수 있습니다."
                      : "공유본과 최종본 가운데 폴더에 없는 것만 저장합니다. 이미 있는 파일은 건너뜁니다."}
              </p>
              {/* 단추 순서 = 예 · 아니오(Jay 2026-09-21) */}
              <div className="export-modal-btns">
                <button
                  type="button"
                  className="export-ghost-btn strong"
                  disabled={!(ask.action === "final" ? canFinal : canManage)}
                  onClick={() => {
                    const action = ask.action;
                    setAsk(null);
                    if (action === "compare") void onCompare();
                    else if (action === "update") void onSave("all");
                    else if (action !== "mirror") void onSave(action);
                  }}
                >
                  예
                </button>
                <button type="button" className="export-ghost-btn" onClick={() => setAsk(null)}>
                  아니오
                </button>
              </div>
            </div>
          </div>
        )}

        {ask?.action === "mirror" && compare && (
          <div ref={askRef} className="export-modal" role="dialog" aria-modal="true" aria-label="미러 확인">
            <div className="export-modal-box">
              <h3>렌더 폴더를 프로그램과 똑같이 맞추시겠습니까?</h3>
              <p>
                새로 저장 <b className="add">{compare.to_add.length}</b>개 · 정리 <b className="rm">{compare.extra.length}</b>개.
                <br />
                정리되는 파일은 지우지 않고 렌더 폴더의 <code>_mvhub_removed</code> 아래로 옮깁니다. 우리 앱이 저장한 파일(이름 규칙과 파일 안의 각인이 모두 맞는 것)만 옮기고,
                {compare.unknown > 0 ? ` 모르는 파일 ${compare.unknown}개는` : " 사람이 넣은 파일은"} 건드리지 않습니다.
              </p>
              {ask.many && <p className="export-err">정리할 파일이 남는 파일보다 많습니다. 목록이 맞는지 한 번 더 확인해 주세요.</p>}
              {compare.extra.length > 0 && (
                <ul className="export-history-list export-target-list">
                  {compare.extra.map((item) => (
                    <li key={item.folder_path + item.filename}>
                      <span className="export-sign rm">−</span>
                      <code className="export-history-path">{item.folder_path} · {item.filename}</code>
                    </li>
                  ))}
                </ul>
              )}
              {/* 문구는 단추에서 떼어 단추 바로 앞에 둔다(Jay 2026-09-21 A안) — 누르기 전에 개수를 읽게 */}
              <div className="export-modal-btns">
                <span className="export-modal-note">
                  <b className="rm">{compare.extra.length}</b>개 옮기고 <b className="add">{compare.to_add.length}</b>개 저장
                </span>
                <button type="button" className="export-ghost-btn danger strong" disabled={!canManage} onClick={() => onMirror(!!ask.many)}>
                  예
                </button>
                <button type="button" className="export-ghost-btn" onClick={() => setAsk(null)}>
                  아니오
                </button>
              </div>
            </div>
          </div>
        )}

        {compare && (
          <div className="export-compare">
            <div className="export-compare-head">
              <b>비교 결과</b>
              <span className="export-pill add">새로 저장할 것 {compare.to_add.length}</span>
              <span className="export-pill rm">폴더에만 남은 것 {compare.extra.length}</span>
              <span className="export-pill">같음 {compare.same}</span>
              {compare.blocked.length > 0 && <span className="export-pill unk">저장 불가 {compare.blocked.length}</span>}
              {compare.unknown > 0 && <span className="export-pill unk">모르는 파일 {compare.unknown} · 건드리지 않음</span>}
            </div>
            {[
              { key: "add", sign: "+", title: "새로 저장할 것 — 프로그램에는 있는데 폴더에 없다(업데이트가 저장)", items: compare.to_add },
              { key: "rm", sign: "−", title: "폴더에만 남은 것 — 우리 파일인데 프로그램에서는 더 이상 저장 대상이 아니다(미러가 정리할 것)", items: compare.extra },
            ].map((group) =>
              group.items.length ? (
                <div key={group.key} className="export-compare-group">
                  <div className="export-history-head">{group.title}</div>
                  <ul className="export-history-list export-target-list">
                    {group.items.map((item) => (
                      <li key={group.key + item.folder_path + item.filename + item.gen_id}>
                        <span className={"export-sign " + group.key}>{group.sign}</span>
                        <code className="export-history-path">{item.folder_path} · {item.filename || NAME_PENDING}</code>
                        <span className={"export-badge kind-" + item.kind}>{item.kind === "final" ? "최종" : "공유"}</span>
                      </li>
                    ))}
                  </ul>
                </div>
              ) : null,
            )}
            {compare.cleanup_blocked && <div className="export-target-err export-compare-group">⚠ {compare.cleanup_blocked}</div>}
            {!compare.to_add.length && !compare.extra.length && !compare.cleanup_blocked && <div className="export-hint export-compare-group">폴더가 프로그램과 같습니다.</div>}
          </div>
        )}

        <div className="export-side">
          <div className="export-history">
            <div className="export-history-head">{tr("프로젝트 폴더")}</div>
            <div className="export-tree">
              <FolderTreeView nodes={[{ name: tr("전체"), path: "", count: allTargets.length }, ...tree]}
                selectedPath={folder} onSelect={selectFolder} expanded={expanded} onToggle={path => {
                  const next = new Set(expanded);
                  if (next.has(path)) next.delete(path);
                  else next.add(path);
                  setExpanded(next);
                }} />
            </div>
          </div>
          <div className="export-history">
            <div className="export-history-head export-filter-head">
              <span>{folderPrefix}{tr("저장 대상")} ({targets.length})</span>
              {rowCount > 0 &&
                FILTERS.map((f, i) => (
                  <Fragment key={f.key}>
                    {i === 4 && <i className="export-filter-sep" />}
                    <button type="button" className={"export-filter" + (filter === f.key ? " on" : "")} aria-pressed={filter === f.key} onClick={() => setFilter(f.key)}>
                      {f.label} {f.count}
                    </button>
                  </Fragment>
                ))}
            </div>
            {rowCount ? (
              <div className="export-table-body">
                <div className="export-table-wrap">
                  <table className="export-table">
                    <thead>
                      <tr>
                        {columns.map((label, column) => <th key={label} className={column === 2 ? "file" : undefined}
                          aria-sort={sort.column !== column ? "none" : sort.direction === 1 ? "ascending" : "descending"}>
                          <button type="button" onClick={() => setSort({ column, direction: sort.column === column ? -sort.direction : 1, explicit: true })}>
                            {tr(label)}{sort.column === column && (sort.direction === 1 ? " ▲" : " ▼")}
                          </button>
                        </th>)}
                        <th>{tr("열기")}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {sceneGroups.map(([scene, rows]) => (
                        <Fragment key={rows[0].historyPath ? "past" : "scene:" + scene}>
                          {scene && <tr className="export-group">
                            <td title={scene} className={rows[0].historyPath ? "past" : undefined}>{scene}</td>
                            <td><span>{tr("{n}개").replace("{n}", String(rows.length))}</span></td>
                            <td colSpan={5}>{filter === "all" && rows[0].historyPath && historyRemaining > 0
                              ? tr("{count}개 더 있음").replace("{count}", String(historyRemaining)) : null}</td>
                          </tr>}
                          {rows.map((t, index) => {
                            const state = stateOf(t);
                            const kind = displayKind(t);
                            const known = t.media_type === "image" || t.media_type === "video" || t.media_type === "audio" ? t.media_type : null;
                            const media = referenceMediaTypeFromName(t.filename) ?? known;
                            return (
                              <tr key={t.gen_id} className={index % 2 === 0 ? "odd" : "even"}>
                                <td>
                                  {t.historyPath ? "—" : <span className={"export-badge kind-" + kind}>
                                    {kind === "resolve" && <img src={resolveIcon} alt="" />}{kindLabel[kind]}
                                  </span>}
                                </td>
                                <td>{t.cut || "—"}</td>
                                <td className="file" title={t.historyPath || t.filename || undefined}>
                                  {t.filename || t.reason ? <code>{t.filename || t.gen_id.slice(0, 8)}</code> : <span className="pending">{tr(NAME_PENDING)}</span>}
                                  {t.reason && t.reason !== RENDER_UNLINKED && <span className="export-target-reason">{t.reason}</span>}
                                </td>
                                <td className="dim">{media ? tr(MEDIA_LABEL[media]) : "—"}</td>
                                <td>
                                  <span className={"export-badge " + stateClass[state]}>{tr(stateLabel[state])}</span>
                                </td>
                                <td className="dim">{t.saved_at ? fmtWhen(t.saved_at) : "—"}</td>
                                <td className="acts">
                                  {canOpenFolder && <button type="button"
                                    disabled={!accountVerified || status?.permissions?.final === false || (state !== "saved" && state !== "missing")}
                                    title={tr("저장 폴더 열기")} aria-label={tr("저장 폴더 열기")} onClick={() => void reveal(t.gen_id)}>
                                    <svg {...ICON} width="13" height="13" strokeWidth="2">
                                      <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" />
                                    </svg>
                                    <span>{tr("저장 폴더 열기")}</span>
                                  </button>}
                                  <button type="button" disabled={!!t.historyPath}
                                    title={tr("허브에서 보기")} aria-label={tr("허브에서 보기")} onClick={() => void openPreview(t)}>
                                    <svg {...ICON} width="13" height="13" strokeWidth="2">
                                      <path d="M2 12s3.6-7 10-7 10-7 10 7-3.6 7-10 7S2 12 2 12z" />
                                      <circle cx="12" cy="12" r="3" />
                                    </svg>
                                    <span>{tr("허브에서 보기")}</span>
                                  </button>
                                </td>
                              </tr>
                            );
                          })}
                        </Fragment>
                      ))}
                      {!sceneGroups.length && (
                        <tr>
                          <td colSpan={7} className="export-table-empty">
                            해당하는 것이 없습니다.
                          </td>
                        </tr>
                      )}
                    </tbody>
                  </table>
                </div>
              </div>
            ) : status && !serverOutdated ? (
              <div className="export-hint">저장할 최종본이 없습니다.</div>
            ) : null}
          </div>
        </div>
      </div>
    </div>
  );
}
