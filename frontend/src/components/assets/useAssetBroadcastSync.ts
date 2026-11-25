import { useEffect, useRef } from "react";
import { ASSET_CHANNEL_MESSAGES } from "../../lib/appEvents";
import { openAssetBroadcast } from "../../lib/assetBroadcast";
import { sameAssetProject } from "../../lib/assetProjectNames";
import {
  consumeOwnDomainSync,
  type LibraryMutationOrigin,
} from "../../lib/librarySync";
import { connectProgress } from "../../lib/progressSocket";
import { INTERNAL_COMBINED_PROJECT, INTERNAL_FOLDERS } from "./assetsViewModel";
import { assetResumeRefreshAction } from "./assetRefreshPolicy";

const ASSET_SYNC_DEBOUNCE_MS = 160;
const SEEN_EVENT_LIMIT = 128;

interface UseAssetBroadcastSyncArgs {
  project: string;
  aliases?: Record<string, string>;
  refreshProjectData: (project: string, fresh?: boolean) => Promise<void> | void;
  refreshTree: (project: string, fresh?: boolean) => Promise<void> | void;
  reloadProjects: (keepCurrent?: boolean) => void;
  refreshComments?: () => Promise<void> | void;
}

function originEventKey(origins: readonly LibraryMutationOrigin[] | undefined): string | null {
  if (!origins?.length) return null;
  return origins
    .map((origin) => `${origin.client_id}:${origin.mutation_id}`)
    .sort()
    .join("|");
}

function isRelevantProject(current: string, projects: readonly string[], aliases: Record<string, string>): boolean {
  if (!projects.length) return true;
  return (
    projects.some((project) => sameAssetProject(current, project, aliases)) ||
    (current === INTERNAL_COMBINED_PROJECT &&
      projects.some((project) => INTERNAL_FOLDERS.includes(project)))
  );
}

export function useAssetBroadcastSync({
  project,
  aliases = {},
  refreshProjectData,
  refreshTree,
  reloadProjects,
  refreshComments,
}: UseAssetBroadcastSyncArgs) {
  const projectRef = useRef(project);
  const aliasesRef = useRef(aliases);
  aliasesRef.current = aliases;
  const refreshProjectDataRef = useRef(refreshProjectData);
  const refreshTreeRef = useRef(refreshTree);
  const reloadProjectsRef = useRef(reloadProjects);
  const refreshCommentsRef = useRef(refreshComments);
  projectRef.current = project;
  refreshProjectDataRef.current = refreshProjectData;
  refreshTreeRef.current = refreshTree;
  reloadProjectsRef.current = reloadProjects;
  refreshCommentsRef.current = refreshComments;
  const lastResumeRefreshRef = useRef({ project, at: Date.now() });
  if (lastResumeRefreshRef.current.project !== project) {
    // 프로젝트 전환 자체가 데이터를 읽으므로 직후 focus/visibility 안전망은 중복이다.
    lastResumeRefreshRef.current = { project, at: Date.now() };
  }

  useEffect(() => {
    const pendingProjects = new Set<string>();
    const seenEvents = new Set<string>();
    let allProjects = false;
    let timer: number | undefined;
    let dirtyWhileHidden = false;

    const flush = () => {
      if (timer) clearTimeout(timer);
      timer = undefined;
      if (document.hidden) {
        dirtyWhileHidden = true;
        return;
      }
      dirtyWhileHidden = false;
      const changedProjects = allProjects ? [] : [...pendingProjects];
      allProjects = false;
      pendingProjects.clear();

      lastResumeRefreshRef.current = { project: projectRef.current, at: Date.now() };
      reloadProjectsRef.current(true);
      const current = projectRef.current;
      if (!current || !isRelevantProject(current, changedProjects, aliasesRef.current)) return;
      void Promise.resolve(refreshProjectDataRef.current(current)).catch(() => {});
      void Promise.resolve(refreshCommentsRef.current?.()).catch(() => {});
    };

    const schedule = (
      projects: readonly string[],
      origins?: readonly LibraryMutationOrigin[],
    ) => {
      const eventKey = originEventKey(origins);
      // 메인 창의 WS→BroadcastChannel 전달과 Assets 창의 직접 WS가 같은 알림을 배달한다.
      // 요청 출처 조합을 한 번만 처리해 트리·메타 API를 두 번 읽지 않는다.
      if (eventKey) {
        if (seenEvents.has(eventKey)) return;
        seenEvents.add(eventKey);
        while (seenEvents.size > SEEN_EVENT_LIMIT) {
          const oldest = seenEvents.values().next().value as string | undefined;
          if (!oldest) break;
          seenEvents.delete(oldest);
        }
      }
      // 같은 Assets 창이 이미 낙관 반영/직접 재조회한 성공 요청은 서버 알림 재조회만 생략한다.
      if (consumeOwnDomainSync("assets", origins)) return;
      if (projects.length) projects.forEach((changed) => pendingProjects.add(changed));
      else allProjects = true;
      if (timer) clearTimeout(timer);
      timer = window.setTimeout(flush, ASSET_SYNC_DEBOUNCE_MS);
    };

    const bc = openAssetBroadcast();
    if (bc) {
      bc.onmessage = (event) => {
        if (event.data?.type === ASSET_CHANNEL_MESSAGES.sessionReset) {
          window.location.reload();
          return;
        }
        if (event.data?.type !== ASSET_CHANNEL_MESSAGES.assetsUpdated) return;
        schedule(
          Array.isArray(event.data.projects) ? event.data.projects : [],
          Array.isArray(event.data.origins) ? event.data.origins : undefined,
        );
      };
    }

    const disconnect = connectProgress(
      (message) => {
        if (message.type !== "assets_changed") return;
        schedule(Array.isArray(message.projects) ? message.projects : [], message.origins);
      },
      () => schedule([]),
    );
    const onResume = () => {
      const action = assetResumeRefreshAction({
        hidden: document.hidden,
        dirtyWhileHidden,
        refreshScheduled: timer !== undefined,
        elapsedMs: Date.now() - lastResumeRefreshRef.current.at,
      });
      if (action === "flush") {
        flush();
        return;
      }
      if (action !== "tree") return;
      const current = projectRef.current;
      if (!current) return;
      lastResumeRefreshRef.current = { project: current, at: Date.now() };
      // 감시기가 없거나 이벤트를 놓친 경우의 안전망이므로 서버 캐시도 강제로 건너뛴다.
      void Promise.resolve(refreshTreeRef.current(current, true)).catch(() => {});
    };
    window.addEventListener("focus", onResume);
    document.addEventListener("visibilitychange", onResume);
    return () => {
      if (timer) clearTimeout(timer);
      disconnect();
      bc?.close();
      window.removeEventListener("focus", onResume);
      document.removeEventListener("visibilitychange", onResume);
    };
  }, []);
}
