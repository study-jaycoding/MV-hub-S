import { askNotice } from "../../lib/askConfirm";
// 프로젝트 관리 패널 — 관리자 창의 '프로젝트' 탭 내용. 프로젝트 생성/편집·렌더 폴더
// 라벨링·멤버 프로젝트 역할 부여·보관/삭제·순서변경. 권한(create_project/grant_project_role)은
// 백엔드가 강제하며 여기선 UI 노출만 게이팅한다. 예전엔 대시보드 '+ 프로젝트'로 여는 오버레이였는데
// 관리자 창 탭으로 옮겼다(Jay 2026-10-02) — 창 틀·닫기·Esc 로 창 닫기는 관리자 창이 맡는다.
import { Fragment, useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { api } from "../../api";
import { manageApi } from "../../lib/manageApi";
import { refreshModelPolicy } from "../../lib/modelPolicy";
import {
  projectRoleCounts,
  systemMemberUids,
  visibleAdminMembers,
} from "../../lib/accountIdentity";
import {
  rememberProjectFolderEntry,
  rememberProjectFolderLink,
  type ProjectFolderEntry,
} from "../../lib/projectFolderTree";
import {
  planningBudgetInput,
  validateProjectPlanning,
} from "../../lib/projectPlanning";
import { errorDetail, isHttpStatus } from "../../lib/http";
import { isProjectRolesChanged } from "../../lib/projectApi";
import { useModalFocus } from "../../lib/keyGate";
import { useEscapeClose } from "../../lib/useEscapeClose";
import { useHandleRelease } from "../../lib/useDragEndReset";
import { accountAtRequest, projectMemberSaves, rebaseRoles, sameRoles } from "../../lib/saveQueue";
import { useManageCaps } from "../../lib/useManageCaps";
import { workspaceCommandLabels } from "../../lib/workspaceCommand";
import { AdminIcon, AdminPageHead } from "../admin/AdminParts";
import { ProjectRenderTree } from "../admin/ProjectRenderTree";
import { HostConfirm } from "../common/HostConfirm";
import { ProjectMembersPanel } from "./ProjectMembersPanel";
import { ProjectPlanningFields } from "./ProjectPlanningDialog";
import { CreditPlanFields } from "./CreditPlanFields";
import { draftFromSettings, draftToBody, validateDraft, type CreditPlanDraft } from "../../lib/creditPlan";
import { useManageEditConflict } from "./useManageEditConflict";
import type { Planning } from "./types";
import { defaultProjectRoles } from "../../types";
import type {
  Member,
  Project,
  ProjectFolderState,
  ProjectMember,
  WorkspaceMemberCandidate,
  WorkspaceOption,
} from "../../types";

type ProjectDialogState =
  | {
      mode: "create";
      name: string;
      rootPath: string;
      assetRootPath: string;
      workspaceId: string;
      planning: Planning;
      planningBaseline: Planning;
      budgetInput: string;
      creditPlan?: CreditPlanDraft | null; // 워크스페이스 크레딧 풀·그룹 초안(설정 절이 불러와 채움)
      busy?: boolean;
      error?: string;
    }
  | {
      mode: "rename";
      project: Project;
      name: string;
      rootPath: string;
      assetRootPath: string;
      rootPathBaseline?: string; // 창을 열 때의 렌더 폴더 — 손대지 않았으면 다시 저장하지 않는다(50회차)
      workspaceId: string;
      planning: Planning;
      planningBaseline: Planning;
      budgetInput: string;
      creditPlan?: CreditPlanDraft | null;
      busy?: boolean;
      error?: string;
    };

export function ProjectManagerPanel({
  onDialogOpenChange,
}: {
  // 프로젝트 대화상자가 열렸는지 관리자 창에 알린다 — 열린 동안 관리자 창은 Esc·바깥 클릭에 닫히지 않는다.
  onDialogOpenChange?: (open: boolean) => void;
}) {
  const conflict = useManageEditConflict();
  const caps = useManageCaps();
  const [members, setMembers] = useState<Member[]>([]);
  const [projects, setProjects] = useState<Project[]>([]);
  const [workspaceOptions, setWorkspaceOptions] = useState<WorkspaceOption[]>([]);
  const workspaceLabels = workspaceCommandLabels(workspaceOptions);
  const [workspaceMembers, setWorkspaceMembers] = useState<Record<string, WorkspaceMemberCandidate[]>>({});
  const [workspaceMembersFailed, setWorkspaceMembersFailed] = useState<Record<string, boolean>>({});
  const workspaceReadSeq = useRef<Record<string, number>>({});
  const [projectDialog, setProjectDialog] = useState<ProjectDialogState | null>(null);
  const [creditRowBusy, setCreditRowBusy] = useState(false);
  // 프로젝트 대화상자가 열려 있으면 Esc 는 그것만 닫는다 — 관리자 창까지 닫히면 입력하던 이름이 사라진다.
  // (같은 Esc 를 관리자 창도 받으므로 onDialogOpenChange 로 알려 그쪽은 건너뛰게 한다.)
  const projectDialogOpen = projectDialog !== null;
  const closeDialog = useCallback(() => {
    if (projectDialog?.busy || creditRowBusy) return;
    setProjectDialog(null);
  }, [projectDialog?.busy, creditRowBusy]);
  useEscapeClose(closeDialog, projectDialogOpen && !conflict.active);
  // 대화상자가 떠 있는 동안 초점은 그 안에 — Tab 이 뒤의 프로젝트 표·관리자 창 단추로 나가지 않는다(lib/keyGate '모달의 초점').
  const dialogRef = useRef<HTMLDivElement>(null);
  useModalFocus(dialogRef, projectDialogOpen);
  useEffect(() => {
    if (!projectDialogOpen) return;
    onDialogOpenChange?.(true);
    return () => onDialogOpenChange?.(false);
  }, [projectDialogOpen, onDialogOpenChange]);
  const [projFolders, setProjFolders] = useState<Record<string, ProjectFolderEntry>>({});
  // 렌더폴더 트리를 펼친 프로젝트 — 열 때마다 접힌 상태로 시작한다(Jay 요청 2026-09-16).
  // 이전에는 펼침 목록을 localStorage 에 기억해 복원했는데, 패널을 열면 트리가 저절로
  // 펼쳐지고 그 프로젝트들의 폴더 조회까지 같이 나갔다.
  const [openFolderTrees, setOpenFolderTrees] = useState<Set<string>>(() => new Set());
  const [folderLoading, setFolderLoading] = useState<Record<string, boolean>>({});
  const [activeMembersProjectId, setActiveMembersProjectId] = useState("");
  const [projMembersMap, setProjMembersMap] = useState<Record<string, ProjectMember[]>>({});
  const [projectMembersFailed, setProjectMembersFailed] = useState<Record<string, boolean>>({});
  const memberReadSeq = useRef<Record<string, number>>({});
  const advanceMemberSeq = (pid: string) => {
    memberReadSeq.current[pid] = (memberReadSeq.current[pid] ?? 0) + 1;
    return memberReadSeq.current[pid];
  };
  const [actMsg, setActMsg] = useState("");
  const systemUids = systemMemberUids(members);
  const visibleMembers = visibleAdminMembers(members, systemUids);

  const loadProjectFolderTree = async (pid: string) => {
    setFolderLoading((prev) => ({ ...prev, [pid]: true }));
    try {
      const state = await api.projectFolder(pid);
      rememberProjectFolderEntry(state);
      setProjFolders((prev) => {
        const next = { ...prev };
        if (state.root_path) next[pid] = state;
        else delete next[pid];
        return next;
      });
      return state;
    } catch {
      return null;
    } finally {
      setFolderLoading((prev) => ({ ...prev, [pid]: false }));
    }
  };

  // 보관/삭제/순서변경을 연타하면 먼저 보낸 목록 요청이 늦게 도착해 이미 반영된 최신 목록을
  // 되돌린다 → 마지막 요청의 응답만 반영한다(중첩 요청도 같은 순번으로 판정).
  const projectsReqRef = useRef(0);
  const loadProjects = () => {
    const my = ++projectsReqRef.current;
    const isLatest = () => my === projectsReqRef.current;
    return api
      .projects("team", true)
      .then((r) => {
        if (!isLatest()) return;
        setProjects(r.projects);
        const memberSeq = { ...memberReadSeq.current };
        api
          .allProjectMembers()
          .then((m) => {
            if (!isLatest()) return;
            const newer = Object.keys(memberReadSeq.current).filter(pid => memberSeq[pid] !== memberReadSeq.current[pid]);
            setProjMembersMap(prev => {
              const next = { ...m };
              for (const pid of newer) if (prev[pid]) next[pid] = prev[pid];
              return next;
            });
          })
          .catch(() => {});
        api
          .projectFolderLinks()
          .then((res) => {
            if (!isLatest()) return;
            const next: Record<string, ProjectFolderEntry> = {};
            for (const [pid, link] of Object.entries(res.links || {})) {
              next[pid] = rememberProjectFolderLink(link);
            }
            setProjFolders(next);
          })
          .catch(() => {});
      })
      .catch((reason) => {
        // 받아 둔 목록은 두고 알린다(조작 규칙 41) — 전엔 목록을 비워, 다시 읽기에 한 번 실패하면 프로젝트가 전부 '없음'으로 보였다.
        if (isLatest()) setActMsg(`프로젝트 목록을 불러오지 못했습니다. ${errorDetail(reason)}`);
      });
  };
  useEffect(() => {
    api.members().then(setMembers).catch(() => {});
    api.workspaceOptions().then((r) => setWorkspaceOptions(r.workspaces || [])).catch(() => {});
    loadProjects();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const loadWorkspaceMembers = async (workspaceId: string) => {
    if (!workspaceId || (workspaceMembers[workspaceId] && !workspaceMembersFailed[workspaceId])) return;
    const seq = (workspaceReadSeq.current[workspaceId] ?? 0) + 1;
    workspaceReadSeq.current[workspaceId] = seq;
    try {
      const response = await api.workspaceMembers(workspaceId);
      if (seq !== workspaceReadSeq.current[workspaceId]) return;
      const items = response.members || [];
      setWorkspaceMembers((previous) => ({ ...previous, [workspaceId]: items }));
      setWorkspaceMembersFailed((prev) => ({ ...prev, [workspaceId]: false }));
    } catch {
      if (seq === workspaceReadSeq.current[workspaceId]) setWorkspaceMembersFailed((prev) => ({ ...prev, [workspaceId]: true }));
    }
  };

  const setPM = (pid: string, list: ProjectMember[]) => {
    advanceMemberSeq(pid); // 저장 결과보다 먼저 시작한 조회는 성공·실패 모두 무시한다.
    setProjMembersMap((prev) => ({ ...prev, [pid]: list }));
    setProjectMembersFailed((prev) => ({ ...prev, [pid]: false }));
  };
  const loadProjectMembers = async (pid: string) => {
    const seq = advanceMemberSeq(pid);
    try {
      const list = await api.projectMembers(pid);
      if (seq === memberReadSeq.current[pid]) setPM(pid, list);
    } catch {
      if (seq === memberReadSeq.current[pid]) setProjectMembersFailed((prev) => ({ ...prev, [pid]: true }));
    }
  };
  const toggleProjectMembers = (pid: string) => {
    if (activeMembersProjectId === pid) {
      setActiveMembersProjectId("");
      return;
    }
    setActiveMembersProjectId(pid);
    const project = projects.find((item) => item.id === pid);
    if (project?.workspace_id) void loadWorkspaceMembers(project.workspace_id);
    void loadProjectMembers(pid);
  };
  // 프로젝트 멤버를 바꾸는 일(역할·제거·추가)은 한 줄로 선다(lib/saveQueue — 줄은 모듈 값이라 이 패널이 사라졌다 다시 떠도 이어진다).
  //  역할 저장은 역할 목록 전체를 덮어쓰므로, 차례가 왔을 때 서버의 지금 값을 읽어 화면에서 **바꾼 것만** 얹는다 — 화면의 목록이 낡았어도
  //  (응답 전에 누른 것 · 탭을 다녀와 새로 읽은 반영 전의 목록 · 열 때 먼저 보이는 캐시) 그사이 저장된 역할을 지우지 않는다.
  //  줄이 도는 동안 바꾸는 단추(역할 칩·✕·+ 추가)를 잠그는 것은 그 위의 안내다.
  const memberBusy = useSyncExternalStore(projectMemberSaves.subscribe, projectMemberSaves.busy);
  const whileMemberBusy = projectMemberSaves.run;
  // 올라올 때 이미 저장 중이었으면(탭을 다녀오기 전의 패널이 보낸 것) 그 응답은 사라진 패널이 받는다 — 끝나면 열려 있는 멤버 칸을 새로 읽어
  //  화면을 맞춘다(안 읽어도 저장은 지금 값에서 계산되지만, 방금 저장된 역할이 화면에 안 보인다).
  const inheritedSaveRef = useRef(memberBusy);
  useEffect(() => {
    if (memberBusy || !inheritedSaveRef.current) return;
    inheritedSaveRef.current = false;
    if (!activeMembersProjectId) return;
    void loadProjectMembers(activeMembersProjectId);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [memberBusy]);
  // 그사이 바뀌어 거절됐으면(409) 목록을 새로 읽는다 — 다음에 누를 때의 기준이 지금 값이 되게
  //  안내에 붙일 글을 돌려준다(새로 읽지 못했을 때만)
  const reloadOnConflict = async (pid: string, error: unknown) => {
    if (!isHttpStatus(error, 409)) return "";
    try { setPM(pid, await api.projectMembers(pid)); return ""; }
    catch { return "\n목록도 새로 읽지 못했습니다 — 멤버 칸을 닫았다 다시 여세요."; }
  };
  //  줄을 서 있거나 지금 값을 읽는 사이에 계정이 바뀌었으면 보내지 않는다(`accountAtRequest` — 새 계정의 이름으로 나간다).
  const changeProjRoles = (pid: string, uid: string, roles: string[]) => {
    const shown = projMembersMap[pid]?.find((member) => member.uid === uid)?.roles ?? []; // 누른 순간 화면에 보이던 역할 — 무엇을 바꿨는지의 기준
    const sameAccount = accountAtRequest();
    return whileMemberBusy(async () => {
      try {
        const fresh = await api.projectMembers(pid);
        if (!sameAccount()) return; // 읽기는 해롭지 않다 — 쓰기 직전에 본다
        const current = fresh.find((member) => member.uid === uid);
        if (!current) {
          // 그사이 프로젝트에서 빠진 멤버다 — '역할 없는 멤버'로 보고 저장하면 다시 들어오고 제외 기록까지 풀린다. 목록만 맞춘다.
          setPM(pid, fresh);
          await askNotice("이미 프로젝트에서 빠진 멤버입니다. 다시 넣으려면 '+ 추가'를 쓰세요.");
          return;
        }
        const next = rebaseRoles(current.roles, shown, roles);
        setPM(pid, sameRoles(next, current.roles) ? fresh : await api.setProjectRoles(pid, uid, next, current.roles));
      } catch (e) {
        const stale = await reloadOnConflict(pid, e);
        await askNotice("프로젝트 역할 변경 실패: " + String(e) + stale);
      }
    });
  };
  const addProjectMembers = (pid: string, uids: string[]) => {
    const sameAccount = accountAtRequest();
    return whileMemberBusy(async () => {
      // 추가 후보는 창을 열 때의 목록으로 걸렀다 — 그사이 다른 곳에서 먼저 넣고 역할을 고친 멤버는 건너뛴다(기본 역할로 덮지 않는다).
      const fresh = await api.projectMembers(pid);
      const present = new Set(fresh.map((member) => member.uid));
      if (uids.every((uid) => present.has(uid))) setPM(pid, fresh); // 전부 이미 있었다 — 화면만 맞춘다
      // 넣는 동안 한 번이라도 참가 중으로 보인 사람은 그 뒤 빠졌어도 건너뛴다 — 다른 관리자가 방금 뺀 사람을 되살리지 않게
      const show = (list: typeof fresh) => { setPM(pid, list); list.forEach((member) => present.add(member.uid)); };
      for (const uid of uids) {
        if (present.has(uid)) continue;
        if (!sameAccount()) return; // 요청마다 보내기 직전에 본다(여럿을 넣는 사이에도 바뀔 수 있다)
        const globalRoles =
          members.find((member) => member.uid === uid)?.global_roles ||
          Object.values(workspaceMembers).flat().find((member) => member.uid === uid)?.global_roles;
        const roles = defaultProjectRoles(globalRoles);
        try {
          show(await api.setProjectRoles(pid, uid, roles.length ? roles : ["creator"], null));
        } catch (e) {
          if (!isProjectRolesChanged(e)) throw e; // 서버 연결이 바뀐 409 등 — 남은 사람도 보내지 않는다
          show(await api.projectMembers(pid)); // 읽은 뒤 먼저 들어온 사람 — 위와 같이 건너뛴다. 여기서 못 읽어도(연결 바뀜 등) 멈춘다
        }
      }
    });
  };
  // 제거는 요청 하나다 — 줄만 선다(보이던 역할을 함께 보내, 그사이 바뀌었으면 서버가 거절한다). 계정 확인은 두지 않았다: 줄이 도는 동안 화면이 ✕ 를 잠가(busy) 앞 작업을
  //  기다리는 길이 지금은 없다(줄 자체의 보장은 아니다 — 잠금 없이 부르는 입구가 생기면 여기에도 `accountAtRequest` 를 둘 것).
  const removeProjMember = (pid: string, uid: string) => {
    const shown = projMembersMap[pid]?.find((member) => member.uid === uid)?.roles ?? []; // 누른 순간 화면에 보이던 역할
    return whileMemberBusy(async () => {
      try {
        setPM(pid, await api.removeProjectMember(pid, uid, shown));
      } catch (e) {
        const stale = await reloadOnConflict(pid, e);
        await askNotice("멤버 제거 실패: " + String(e) + stale);
      }
    });
  };
  const projRoleCounts = (pid: string) => projectRoleCounts(projMembersMap[pid] || [], systemUids);

  // 설정 창을 여는 조회의 순번 — 늦게 온 앞 조회가 그사이 연 다른 창(다른 프로젝트의 설정·새 프로젝트)을 갈아 끼우지 않게 한다(조작 규칙 40).
  //  전엔 A 의 ✎ 를 누르고 응답 전에 B 의 ✎(또는 '+ 새 프로젝트')를 누르면, 늦게 온 A 가 B 의 창과 적던 글을 A 로 바꿨다.
  const settingsOpenSeqRef = useRef(0);
  // 설정 조회가 도는 줄(프로젝트 id) — ✎ 를 누른 뒤 응답까지 아무 표시가 없어 또 눌렀다(25회차 미룸 → 28회차 Jay 결정). 그 줄의 ✎ 만 고리로 바뀌고
  //  잠긴다, 다른 줄은 그대로(누르면 순번이 넘어가 표시가 그 줄로 옮겨 간다).
  const [settingsLoadingId, setSettingsLoadingId] = useState<string | null>(null);
  const createProject = () => {
    settingsOpenSeqRef.current += 1;
    setSettingsLoadingId(null); // 순번이 넘어갔다 — 돌던 ✎ 조회의 표시는 여기서 걷는다(그 조회의 finally 는 순번이 달라 안 걷는다)
    const workspaceId = workspaceOptions[0]?.id || "";
    setProjectDialog({
      mode: "create",
      name: "",
      rootPath: "",
      assetRootPath: "",
      workspaceId,
      planning: { status: "active", budget_period: "month" },
      planningBaseline: {},
      budgetInput: "",
    });
    if (workspaceId) void loadWorkspaceMembers(workspaceId);
  };
  const renameProject = async (p: Project) => {
    const seq = ++settingsOpenSeqRef.current;
    setSettingsLoadingId(p.id);
    try {
      const [loadedFolder, planning] = await Promise.all([
        projFolders[p.id]
          ? Promise.resolve(projFolders[p.id])
          : loadProjectFolderTree(p.id),
        manageApi.getPlanning(p.id),
      ]);
      if (seq !== settingsOpenSeqRef.current) return;
      const folder: ProjectFolderEntry | ProjectFolderState | null = loadedFolder;
      const workspaceId = p.workspace_id || workspaceOptions[0]?.id || "";
      setProjectDialog({
        mode: "rename",
        project: p,
        name: p.name,
        rootPath: folder?.root_path || "",
        assetRootPath: p.asset_root_path || "",
        rootPathBaseline: folder?.root_path || "",
        workspaceId,
        planning: { status: "active", ...planning },
        planningBaseline: planning,
        budgetInput: planningBudgetInput(planning),
      });
      if (workspaceId) void loadWorkspaceMembers(workspaceId);
    } catch (reason) {
      if (seq !== settingsOpenSeqRef.current) return; // 그사이 다른 창을 열었다 — 앞 조회의 실패를 그 위에 알리지 않는다
      setActMsg(`프로젝트 설정을 불러오지 못했습니다. ${String(reason).replace(/^Error:\s*/, "")}`);
    } finally {
      if (seq === settingsOpenSeqRef.current) setSettingsLoadingId(null); // 뒤에 다른 조회가 시작됐으면 표시는 그쪽 것이다
    }
  };
  const saveProjectFolderLink = async (pid: string, rootPath: string, selectedPath: string) => {
    try {
      const state = await api.setProjectFolder(pid, {
        root_path: rootPath,
        selected_path: rootPath ? selectedPath : "",
      });
      rememberProjectFolderEntry(state);
      setProjFolders((cur) => {
        const next = { ...cur };
        if (state.root_path) next[pid] = state;
        else delete next[pid];
        return next;
      });
      setOpenFolderTrees((prevSet) => {
        const next = new Set(prevSet);
        if (state.root_path) next.add(pid);
        else next.delete(pid);
        return next;
      });
      return state;
    } catch (e) {
      setActMsg(
        `프로젝트는 저장됐지만 렌더 폴더 경로는 저장하지 못했습니다. ${String(e).replace(/^Error:\s*/, "")}`,
      );
      return null;
    }
  };
  const saveProjectDialog = async () => {
    if (!projectDialog || projectDialog.busy || creditRowBusy) return;
    const name = projectDialog.name.trim();
    const rootPath = projectDialog.rootPath.trim();
    if (!name) {
      setProjectDialog({ ...projectDialog, error: "프로젝트 이름을 입력하세요." });
      return;
    }
    const planningResult = validateProjectPlanning(
      projectDialog.planning,
      projectDialog.budgetInput,
    );
    if (!planningResult.planning) {
      setProjectDialog({ ...projectDialog, error: planningResult.error });
      return;
    }
    const creditDraft = projectDialog.creditPlan;
    if (creditDraft?.dirty) {
      const creditError = validateDraft(creditDraft);
      if (creditError) {
        setProjectDialog({ ...projectDialog, error: creditError });
        return;
      }
    }
    const workspace = workspaceOptions.find((item) => item.id === projectDialog.workspaceId);
    if (!workspace) {
      setProjectDialog({
        ...projectDialog,
        error: workspaceOptions.length
          ? "워크스페이스를 선택하세요."
          : "에이전트 동기화 후 확인된 워크스페이스가 있어야 프로젝트를 만들 수 있습니다.",
      });
      return;
    }
    const workspaceContext = { scope: "team" as const, id: workspace.id, name: workspace.name };
    setProjectDialog({ ...projectDialog, busy: true, error: "" });
    let pending = projectDialog;
    const savedParts: string[] = [];
    let folderSaveFailed = false;
    try {
      if (projectDialog.mode === "create") {
        // 같은 이름의 프로젝트가 이미 있으면 서버는 새로 만들지 않고 **그 프로젝트를 돌려준다**(멱등 생성 — 대소문자·앞뒤 공백만 달라도).
        //  그것을 새 프로젝트로 알고 아래 저장을 이어 가면, 빈칸으로 둔 렌더 폴더가 기존 프로젝트의 폴더 연결을 지운다(조작 규칙 49).
        //  이 창이 뜬 뒤에 만들어진 것까지 잡도록 돌려받은 id 로도 한 번 더 본다.
        const taken = "같은 이름의 프로젝트가 이미 있습니다 — 그 프로젝트의 설정(✎)에서 고치거나 다른 이름을 쓰세요.";
        //  비교는 서버와 같게 — 앞뒤 공백을 떼고 **영문 대소문자만** 접는다(서버의 SQLite LOWER 는 Ä·ä 를 다른 글자로 본다).
        const fold = (text: string) => text.trim().replace(/[A-Z]/g, (letter) => letter.toLowerCase());
        const sameName = (item: Project) => !item.archived && fold(item.name) === fold(name);
        if (projects.some(sameName)) throw new Error(taken);
        const created = await api.createProject(name, "team", workspaceContext);
        if (projects.some((item) => item.id === created.id)) throw new Error(taken);
        // 새 프로젝트의 렌더 폴더 기준은 빈칸으로 못 박는다 — 뒤 저장이 실패해 다시 저장할 때, 그사이 남이 연결한 폴더를 '내가 지운 것'으로 보지 않게(Codex 검토)
        pending = { ...projectDialog, mode: "rename", project: created, rootPathBaseline: "" };
        savedParts.push("프로젝트 생성");
      } else {
        // 손댄 칸만 보낸다 — 예산만(또는 이름만·워크스페이스만) 고쳐도 창을 열 때의 나머지 값을 다시 보내, 그사이 남이 바꾼 것을 되돌렸다(50회차)
        const renamed = name !== projectDialog.project.name;
        const moved = workspace.id !== projectDialog.project.workspace_id;
        if (renamed || moved) {
          await api.updateProject(projectDialog.project.id, { ...(renamed ? { name } : {}), ...(moved ? { workspace: workspaceContext } : {}) });
          savedParts.push(renamed && moved ? "프로젝트 이름·워크스페이스" : renamed ? "프로젝트 이름" : "워크스페이스");
          if (pending.mode === "rename") { // 다시 저장할 때의 기준
            pending = { ...pending, project: { ...pending.project, ...(renamed ? { name } : {}), ...(moved ? { workspace_id: workspace.id } : {}) } };
          }
        }
      }
      if (pending.mode !== "rename") return;
      const assetRoot = pending.assetRootPath.trim();
      if (assetRoot !== (pending.project.asset_root_path || "")) {
        const saved = await api.updateProject(pending.project.id, { asset_root_path: assetRoot });
        pending = { ...pending, project: { ...pending.project, asset_root_path: saved.asset_root_path } };
        savedParts.push("Assets 보관 폴더");
      }
      const planning = await conflict.savePlanning(pending.project.id, pending.planningBaseline, planningResult.planning);
      pending = { ...pending, planning, planningBaseline: planning, budgetInput: planningBudgetInput(planning) };
      savedParts.push("일정·예산");
      setProjectDialog({ ...pending, busy: true });
      const prev = projFolders[pending.project.id];
      // 렌더 폴더도 손댔을 때만 — 창을 열 때 읽은 값을 다시 저장하면 그사이 남이 바꾼 폴더 연결을 되돌린다(50회차). 새 프로젝트는 기준이 빈칸.
      const rootBaseline = pending.rootPathBaseline ?? "";
      if (rootPath !== rootBaseline) {
        folderSaveFailed = !(await saveProjectFolderLink(pending.project.id, rootPath, rootPath ? prev?.selected_path || "" : ""));
        if (!folderSaveFailed) {
          savedParts.push("렌더 폴더");
          pending = { ...pending, rootPathBaseline: rootPath }; // 다시 저장할 때의 기준
        }
      }
      if (creditDraft?.dirty && creditDraft.loadedFor === workspace.id) {
        if (!creditDraft.baseline) throw new Error("크레딧 편집 시작값이 없습니다. 입력은 유지됩니다.");
        const saved = await conflict.saveCredit(workspace.id, creditDraft.baseline, draftToBody(creditDraft));
        pending = { ...pending, creditPlan: draftFromSettings(saved) };
        savedParts.push("크레딧 풀·그룹");
        refreshModelPolicy();
      }
      if (folderSaveFailed) throw new Error("렌더 폴더 경로 저장 실패. 나머지 저장은 취소되지 않았습니다.");
      setProjectDialog(null);
      setActMsg(`${name} 프로젝트 설정을 저장했습니다.`);
      loadProjects();
    } catch (e) {
      const partial = savedParts.length ? `일부 저장됨: ${savedParts.join(", ")}. 이미 저장한 항목은 취소되지 않습니다. ` : "";
      const error = `${partial}${String(e).replace(/^Error:\s*/, "")} 미저장 입력은 유지했습니다.`;
      setProjectDialog({ ...pending, busy: false, error });
      if (savedParts.length) { setActMsg(error); loadProjects(); }
    }
  };
  const toggleFolderTree = (pid: string) => {
    if (openFolderTrees.has(pid)) {
      setOpenFolderTrees((prev) => {
        const next = new Set(prev);
        next.delete(pid);
        return next;
      });
      return;
    }
    setOpenFolderTrees((prev) => new Set(prev).add(pid));
    if (!projFolders[pid]?.tree) loadProjectFolderTree(pid);
  };
  const selectProjectFolder = async (pid: string, path: string) => {
    const cur = projFolders[pid];
    if (!cur?.root_path) return;
    setProjFolders((prev) => ({ ...prev, [pid]: { ...cur, selected_path: path } }));
    try {
      const link = await api.setProjectFolderSelection(pid, path);
      setProjFolders((prev) => {
        const state = rememberProjectFolderEntry({ ...(prev[pid] ?? cur), ...link });
        return { ...prev, [pid]: state };
      });
    } catch {
      loadProjectFolderTree(pid);
    }
  };
  // 실패하면 알린다(조작 규칙 41) — 전엔 받는 곳이 없어 단추를 눌러도 아무 일도 안 일어난 것처럼 보였다(보관·삭제·순서).
  const failed = (what: string, reason: unknown) => setActMsg(`${what} ${errorDetail(reason)}`);
  const toggleArchive = async (p: Project) => {
    try {
      await api.updateProject(p.id, { archived: !p.archived });
    } catch (reason) {
      failed(p.archived ? "보관을 해제하지 못했습니다." : "보관하지 못했습니다.", reason);
      return;
    }
    loadProjects();
  };
  const [dragArmed, setDragArmed] = useState(false);
  const orderSavingRef = useRef(false);
  useHandleRelease(dragArmed, () => setDragArmed(false)); // 손잡이 밖에서 떼거나 누른 채 창을 떠나도 내린다
  const [dragId, setDragId] = useState<string | null>(null); // 번호가 아니라 id 로 — 끄는 사이 목록을 다시 읽으면 번호는 다른 프로젝트다(조작 규칙 45)
  const [overIdx, setOverIdx] = useState<number | null>(null);
  const dropProjectAt = async (toIdx: number) => {
    const from = projects.findIndex((project) => project.id === dragId); // 끄는 사이 사라졌으면 -1 — 아무것도 옮기지 않는다
    setDragArmed(false);
    setDragId(null);
    setOverIdx(null);
    // 순서 저장이 도는 동안에는 다음 끌기를 받지 않는다(조작 규칙 39) — 겹친 두 저장이 다 실패하면 둘째는 '저장 안 된 첫째의 순서'로 되돌린다
    if (from < 0 || from === toIdx || orderSavingRef.current) return;
    const previous = projects;
    const next = projects.slice();
    const [moved] = next.splice(from, 1);
    next.splice(toIdx, 0, moved);
    setProjects(next);
    orderSavingRef.current = true;
    try {
      await api.reorderProjects(next.map((x) => x.id));
    } catch (reason) {
      // 끌기 전 순서로 되돌리고 알린다 — 그사이 목록이 다시 그려졌으면(다른 변경) 그것을 둔다
      setProjects((current) => (current === next ? previous : current));
      failed("순서를 저장하지 못했습니다 — 원래 순서로 되돌렸습니다.", reason);
    } finally {
      orderSavingRef.current = false;
    }
  };
  const [deleteTarget, setDeleteTarget] = useState<Project | null>(null); // 삭제를 묻는 프로젝트 — 브라우저 기본 확인창 대신 앱 확인 창
  const deleteProject = async (p: Project) => {
    setDeleteTarget(null);
    try {
      await api.deleteProject(p.id);
    } catch (reason) {
      failed(`'${p.name}' 을(를) 삭제하지 못했습니다.`, reason);
      return;
    }
    if (activeMembersProjectId === p.id) setActiveMembersProjectId("");
    loadProjects();
  };

  const activeMembersProject = projects.find((project) => project.id === activeMembersProjectId);
  const activeMemberCandidates = activeMembersProject
    ? activeMembersProject.workspace_id
      ? workspaceMembers[activeMembersProject.workspace_id]
      : visibleMembers
    : undefined;

  // 멤버 칸이 열리면(members-open) 창 크기는 그대로 두고 표의 역할 인원·생성물 칸을 접는다 — admin-auth-compare.css
  return (
    <>
        <div className={`project-admin-layout${activeMembersProject ? " members-open" : ""}`}>
          <div className="project-admin-list">
            <section className="admin-section">
          <AdminPageHead title="프로젝트" desc="프로젝트를 만들고 멤버에게 프로젝트 역할을 줍니다.">
            {caps.createProject && (
              <button className="admin-add" onClick={createProject}>
                + 새 프로젝트
              </button>
            )}
          </AdminPageHead>
          {actMsg && <div className="admin-note-sub">{actMsg}</div>}
          {projects.length === 0 && <div className="admin-empty">프로젝트가 없습니다.</div>}
          <table className="admin-table">
            {projects.length > 0 && (
              <thead>
                <tr>
                  <th>프로젝트</th>
                  <th className="proj-col-roles">역할 인원</th>
                  <th className="admin-num proj-col-count">생성물</th>
                  <th aria-label="관리" />
                </tr>
              </thead>
            )}
            <tbody>
              {projects.map((p, idx) => (
                <Fragment key={p.id}>
                  <tr
                    className={
                      (p.archived ? "archived" : "") +
                      (dragId === p.id ? " row-dragging" : "") +
                      (overIdx === idx && dragId !== p.id ? " row-dragover" : "")
                    }
                    draggable={dragArmed}
                    onDragStart={(e) => {
                      setDragId(p.id);
                      e.dataTransfer.effectAllowed = "move";
                    }}
                    onDragOver={(e) => {
                      if (dragId === null) return;
                      e.preventDefault();
                      if (overIdx !== idx) setOverIdx(idx);
                    }}
                    onDrop={(e) => {
                      e.preventDefault();
                      dropProjectAt(idx);
                    }}
                    onDragEnd={() => {
                      setDragArmed(false);
                      setDragId(null);
                      setOverIdx(null);
                    }}
                  >
                    <td className="admin-pname">
                      {caps.createProject && (
                        <span
                          className="proj-drag-handle"
                          title="드래그해서 순서 변경"
                          onMouseDown={() => setDragArmed(true)}
                          onMouseUp={() => setDragArmed(false)}
                        >
                          ⠿
                        </span>
                      )}
                      <span className="admin-pname-text">{p.name}</span>
                      <span className="admin-badge proj-workspace-badge">
                        {p.workspace_name || "워크스페이스 미지정"}
                      </span>
                      {p.archived && <span className="admin-badge">보관됨</span>}
                      {projFolders[p.id]?.root_path && (
                        <span className="proj-folder-path" title={projFolders[p.id]?.root_path}>
                          {projFolders[p.id]?.root_path}
                        </span>
                      )}
                    </td>
                    <td className="proj-col-roles">
                      <span className="proj-rolecount" title="멤버 역할 인원(복수 역할은 각각 셈)">
                        {(() => {
                          if (projectMembersFailed[p.id] && !projMembersMap[p.id]) return "멤버 조회 실패";
                          const rc = projRoleCounts(p.id);
                          return `PM ${rc.project_manager} · Sup ${rc.supervisor} · Creator ${rc.creator}`;
                        })()}
                      </span>
                    </td>
                    <td className="admin-count admin-num proj-col-count" title="생성물 수(프로젝트 전체)">
                      {(p.total ?? p.count)?.toLocaleString()}
                    </td>
                    <td className="admin-pactions">
                      {caps.grantRole && (
                        <button
                          className={activeMembersProjectId === p.id ? "on" : ""}
                          onClick={() => void toggleProjectMembers(p.id)}
                          title="멤버 역할 부여(작업·검수)"
                          aria-label="멤버 역할 부여"
                        >
                          <AdminIcon name="roles" />
                        </button>
                      )}
                      <button
                        className={openFolderTrees.has(p.id) ? "on" : ""}
                        onClick={() => toggleFolderTree(p.id)}
                        disabled={!projFolders[p.id]?.root_path}
                        title={
                          projFolders[p.id]?.root_path
                            ? "Render 폴더 구조 보기"
                            : "이름 변경에서 렌더 폴더 경로를 먼저 지정하세요"
                        }
                        aria-label="Render 폴더 구조 보기"
                      >
                        <AdminIcon name="folder" />
                      </button>
                      {caps.createProject && (
                        <>
                          <button
                            onClick={() => renameProject(p)}
                            title="프로젝트 설정"
                            aria-label="프로젝트 설정"
                            disabled={settingsLoadingId === p.id}
                            aria-busy={settingsLoadingId === p.id || undefined}
                            className={settingsLoadingId === p.id ? "on" : ""}
                          >
                            {settingsLoadingId === p.id ? <i className="busy-ring" aria-hidden="true" /> : <AdminIcon name="pencil" />}
                          </button>
                          {settingsLoadingId === p.id && (
                            <span className="admin-pact-hint" role="status">설정 불러오는 중</span>
                          )}
                          <button
                            className="admin-pact-archive"
                            onClick={() => toggleArchive(p)}
                            title={p.archived ? "보관 해제 — 메인으로 되돌림" : "보관 — 메인에서 숨김(데이터 보존)"}
                            aria-label={p.archived ? "보관 해제" : "보관"}
                          >
                            <AdminIcon name={p.archived ? "restore" : "archive"} />
                          </button>
                          <button onClick={() => setDeleteTarget(p)} title="삭제" aria-label="삭제">
                            <AdminIcon name="trash" />
                          </button>
                        </>
                      )}
                    </td>
                  </tr>
                  {openFolderTrees.has(p.id) && projFolders[p.id]?.root_path && (
                    <tr className="proj-folder-row">
                      <td colSpan={4}>
                        <ProjectRenderTree
                          state={projFolders[p.id]}
                          loading={folderLoading[p.id]}
                          onSelect={(path) => selectProjectFolder(p.id, path)}
                        />
                      </td>
                    </tr>
                  )}
                </Fragment>
              ))}
            </tbody>
          </table>
            </section>
          </div>
          {activeMembersProject && (
            <ProjectMembersPanel
              key={activeMembersProject.id}
              project={activeMembersProject}
              projectMembers={projMembersMap[activeMembersProject.id]}
              projectMembersFailed={projectMembersFailed[activeMembersProject.id]}
              candidatesFailed={!!activeMembersProject.workspace_id && workspaceMembersFailed[activeMembersProject.workspace_id]}
              candidates={activeMemberCandidates}
              systemUids={systemUids}
              onClose={() => setActiveMembersProjectId("")}
              busy={memberBusy}
              onRolesChange={(uid, roles) => changeProjRoles(activeMembersProject.id, uid, roles)}
              onRemove={(uid) => removeProjMember(activeMembersProject.id, uid)}
              onAddMembers={(uids) => addProjectMembers(activeMembersProject.id, uids)}
            />
          )}
        </div>

        {projectDialog && (
          <div className="admin-confirm-backdrop" onMouseDown={() => { if (!projectDialog.busy && !creditRowBusy) setProjectDialog(null); }}>
            {/* 카드 + 카드 밖 하단 중앙의 저장·닫기(Jay 2026-09-10) — 세로 묶음이라 카드가 길어도 단추는 항상 아래에 */}
            <div ref={dialogRef} className="project-dialog-stack" onMouseDown={(e) => e.stopPropagation()}>
            <div className="admin-confirm admin-project-dialog">
              <fieldset className="manage-edit-fields" disabled={projectDialog.busy || creditRowBusy}>
              <p className="admin-confirm-q">
                {projectDialog.mode === "create" ? "새 프로젝트" : "프로젝트 설정"}
              </p>
              <label className="admin-field">
                <span>프로젝트 이름</span>
                <input
                  className="settings-input"
                  placeholder="프로젝트 이름"
                  value={projectDialog.name}
                  onChange={(e) => setProjectDialog({ ...projectDialog, name: e.target.value, error: "" })}
                  onKeyDown={(e) => e.key === "Enter" && saveProjectDialog()}
                  autoFocus
                />
              </label>
              <label className="admin-field">
                <span>워크스페이스</span>
                <select
                  className="settings-input"
                  value={projectDialog.workspaceId}
                  onChange={(e) => {
                    const workspaceId = e.target.value;
                    setProjectDialog({
                      ...projectDialog,
                      workspaceId,
                      error: "",
                    });
                    void loadWorkspaceMembers(workspaceId);
                  }}
                >
                  {workspaceOptions.length === 0 && <option value="">확인된 워크스페이스 없음</option>}
                  {workspaceOptions.map((workspace) => (
                    <option key={workspace.id} value={workspace.id}>
                      {workspaceLabels.get(workspace.id) ?? workspace.name} · 멤버 {workspace.member_count}명
                    </option>
                  ))}
                </select>
              </label>
              <label className="admin-field">
                <span>렌더 폴더 경로</span>
                <input
                  className="settings-input"
                  placeholder="예: D:\\Project\\Act_01"
                  value={projectDialog.rootPath}
                  onChange={(e) => setProjectDialog({ ...projectDialog, rootPath: e.target.value, error: "" })}
                  onKeyDown={(e) => e.key === "Enter" && saveProjectDialog()}
                />
              </label>
              <div className="admin-note-sub">
                경로를 넣으면 그 안의 Render 폴더 구조가 프로젝트 아래에 표시됩니다.
              </div>
              <label className="admin-field">
                <span>Assets 보관 폴더</span>
                <input className="settings-input" placeholder="예: Z:\\PROJECT_MUDX\\10_ai\\assets"
                  value={projectDialog.assetRootPath}
                  onChange={(e) => setProjectDialog({ ...projectDialog, assetRootPath: e.target.value, error: "" })}
                  onKeyDown={(e) => e.key === "Enter" && saveProjectDialog()} />
              </label>
              <div className="admin-note-sub">캡처·가져온 자료를 이 폴더의 imp_cap/표시이름에 자동 보관합니다.</div>
              {projectDialog.mode === "create" && projectDialog.workspaceId && (
                <div className="project-member-picker">
                  <div className="project-member-picker-head">
                    <strong>워크스페이스 멤버 자동 추가</strong>
                    <span>
                      {(() => {
                        if (workspaceMembersFailed[projectDialog.workspaceId]) return null;
                        const connected = workspaceMembers[projectDialog.workspaceId]?.length || 0;
                        const reported = workspaceOptions.find(
                          (workspace) => workspace.id === projectDialog.workspaceId,
                        )?.member_count || 0;
                        const waiting = Math.max(0, reported - connected);
                        return `${connected}명 자동 추가${waiting ? ` · 연결 대기 ${waiting}명` : ""}`;
                      })()}
                    </span>
                  </div>
                  <div className="project-member-picker-list">
                    {(workspaceMembers[projectDialog.workspaceId] || [])
                      .map((member) => {
                        return (
                          <div key={member.uid} className="project-member-pick auto on">
                            <span className="admin-dot" />
                            <span>
                              <strong>{member.name || member.email?.split("@")[0] || "팀원"}</strong>
                              <small>{member.email || member.workspace_role || "워크스페이스 멤버"}</small>
                            </span>
                          </div>
                        );
                      })}
                    {(workspaceMembersFailed[projectDialog.workspaceId] || workspaceMembers[projectDialog.workspaceId] === undefined) && (
                      <div className="admin-empty">{workspaceMembersFailed[projectDialog.workspaceId] ? "멤버 조회 실패" : "멤버 불러오는 중"}</div>
                    )}
                    {!workspaceMembersFailed[projectDialog.workspaceId] && workspaceMembers[projectDialog.workspaceId]?.length === 0 && (
                      <div className="admin-empty">이 워크스페이스에서 확인된 멤버가 없습니다.</div>
                    )}
                  </div>
                  <div className="admin-note-sub project-auto-member-note">
                    프로젝트를 저장하면 계정 연결이 끝난 워크스페이스 멤버가 기본 역할로 자동 등록됩니다. 역할은 생성 후 멤버 칸에서 조정할 수 있습니다.
                  </div>
                </div>
              )}
              <section className="project-settings-section">
                <h5>일정·예산</h5>
                <ProjectPlanningFields
                  form={projectDialog.planning}
                  budgetInput={projectDialog.budgetInput}
                  onFormChange={(planning) => setProjectDialog({
                    ...projectDialog,
                    planning,
                    error: "",
                  })}
                  onBudgetInputChange={(budgetInput) => setProjectDialog({
                    ...projectDialog,
                    budgetInput,
                    error: "",
                  })}
                />
              </section>
              </fieldset>
              <CreditPlanFields
                workspaceId={projectDialog.workspaceId}
                draft={projectDialog.creditPlan ?? null}
                onBusyChange={setCreditRowBusy}
                disabled={projectDialog.busy}
                onChange={(creditPlan) => setProjectDialog((cur) => (cur ? { ...cur, creditPlan, error: "" } : cur))}
              />
              {projectDialog.error && <div className="login-error">{projectDialog.error}</div>}
            </div>
            <div className="admin-confirm-actions project-dialog-actions">
              <button className="admin-confirm-yes" onClick={saveProjectDialog} disabled={projectDialog.busy || creditRowBusy}>
                {projectDialog.busy ? "저장 중" : "저장"}
              </button>
              <button className="admin-confirm-no" disabled={projectDialog.busy || creditRowBusy} onClick={() => setProjectDialog(null)}>
                닫기
              </button>
            </div>
            </div>
          </div>
        )}
        {deleteTarget && (
          <HostConfirm
            label="프로젝트 삭제"
            title="프로젝트 삭제"
            confirmLabel="삭제"
            onConfirm={() => void deleteProject(deleteTarget)}
            onCancel={() => setDeleteTarget(null)}
          >
            프로젝트 '{deleteTarget.name}' 을(를) 삭제합니다. 결과물은 미분류로 돌아갑니다.
          </HostConfirm>
        )}
        {conflict.dialog}
    </>
  );
}
