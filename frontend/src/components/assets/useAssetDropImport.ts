import { askNotice } from "../../lib/askConfirm";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { DragEvent } from "react";
import { api } from "../../api";
import { dataTransferHasFiles, filesFromDataTransfer, referenceMediaTypeFromName, type ReferenceMediaType } from "../../lib/media";
import { DRAG_TYPES } from "../../lib/dragTypes";
import { flashMsg } from "../../lib/flash";
import { captureSubmissionScope } from "../../app/operationContext";
import { APP_EVENTS } from "../../lib/appEvents";
import { STORAGE_KEYS } from "../../lib/storageKeys";
import { t } from "../../lib/i18n";
import { useDragEndReset } from "../../lib/useDragEndReset";
import type { AssetDestinationResult, AssetDestinationSelection, AssetDestinationTarget } from "../../shared/contracts/assets";
import type { AssetUploadResult } from "../../lib/assetsApi";

export const acceptsAssetFiles = (transfer: DataTransfer) =>
  !Array.from(transfer.types).some(type => type === DRAG_TYPES.asset || type === DRAG_TYPES.generationList || type === DRAG_TYPES.generation) && dataTransferHasFiles(transfer);
export const acceptsAssetGenerations = (transfer: DataTransfer) =>
  !Array.from(transfer.types).includes(DRAG_TYPES.asset)
  && Array.from(transfer.types).some(type => type === DRAG_TYPES.generationList || type === DRAG_TYPES.generation);
export const assetDroppedGenerationIds = (transfer: DataTransfer) => [...new Set(
  (transfer.getData(DRAG_TYPES.generationList) || transfer.getData(DRAG_TYPES.generation)).split(",").map(id => id.trim()).filter(Boolean))];
export type AssetImportPlaced = (items: { path: string; index: number }[]) => void;

export function useAssetFolderDrop(onFiles?: (files: File[], dir: string) => void, onGenerations?: (ids: string[], dir: string) => void,
  onDestinations?: (context: string, items: AssetDestinationSelection[], dir: string) => void, workspaceId?: string) {
  const [over, setOver] = useState<{ path: string; count: number | null } | null>(null);
  const isDestination = (transfer: DataTransfer) => !!onDestinations && Array.from(transfer.types).includes(DRAG_TYPES.assetDestination);
  const accepts = (transfer: DataTransfer) => isDestination(transfer) || (!!onFiles && acceptsAssetFiles(transfer)) || (!!onGenerations && acceptsAssetGenerations(transfer));
  useDragEndReset(!!over, () => setOver(null));
  return (path: string, name: string) => onFiles || onGenerations || onDestinations ? {
    "data-file-drop-hint": over?.path === path
      ? (over.count === null ? t("{folder}에 넣기") : t("{folder}에 넣기 · {n}개")).replace("{folder}", name).replace("{n}", String(over.count)) : undefined,
    onDragEnter: (event: DragEvent) => {
      if (!accepts(event.dataTransfer)) return;
      event.preventDefault(); event.stopPropagation();
    },
    onDragOver: (event: DragEvent) => {
      if (!accepts(event.dataTransfer)) return;
      event.preventDefault(); event.stopPropagation(); event.dataTransfer.dropEffect = "copy";
      const count = isDestination(event.dataTransfer) || acceptsAssetGenerations(event.dataTransfer) ? null : Array.from(event.dataTransfer.items ?? []).filter(item => item.kind === "file").length || event.dataTransfer.files.length;
      setOver(previous => previous?.path === path && previous.count === count ? previous : { path, count });
    },
    onDragLeave: (event: DragEvent) => {
      if (event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget)) return;
      setOver(null);
    },
    onDrop: (event: DragEvent) => {
      if (!accepts(event.dataTransfer)) return;
      event.preventDefault(); event.stopPropagation(); setOver(null);
      if (isDestination(event.dataTransfer)) {
        try {
          const payload = JSON.parse(event.dataTransfer.getData(DRAG_TYPES.assetDestination));
          if (payload.workspaceId === workspaceId && typeof payload.context === "string" && Array.isArray(payload.items) && payload.items.length
            && payload.items.every((item: AssetDestinationSelection) => typeof item.sync_id === "string" && typeof item.revision === "string"))
            onDestinations?.(payload.context, payload.items, path);
        } catch { /* Invalid drag data cannot fall through to upload. */ }
        return;
      }
      const files = filesFromDataTransfer(event.dataTransfer);
      if (acceptsAssetFiles(event.dataTransfer)) { if (files.length) onFiles?.(files, path); }
      else { const ids = assetDroppedGenerationIds(event.dataTransfer); if (ids.length) onGenerations?.(ids, path); }
    },
  } : {};
}

export interface LocalAssetImport {
  startedAt?: number;
  id: string;
  syncId?: string;
  project: string;
  dir: string;
  localPath: string;
  name: string;
  type: ReferenceMediaType;
  assetContentId: string;
  state: string;
  current: () => boolean;
  revision?: string;
  context?: string;
  sourceProject?: string;
  destinationValid?: boolean;
  errorCode?: string | null;
  doneAt?: number;
}

export function useAssetDropImport({
  dir,
  project,
  workspaceId,
  onImported,
}: {
  dir: string;
  project: string;
  workspaceId?: string;
  // 업로드 후 새로고침 — 가드·캐시가 있는 refreshProjectData 로 위임(전환 중이면 화면 대신 캐시만 갱신).
  onImported: (project: string) => boolean | void | Promise<boolean | void>;
}) {
  const [dropActive, setDropActive] = useState(false);
  // 돌고 있는 반입의 수 — 참/거짓으로 두면 겹친 반입 가운데 먼저 끝난 쪽이 '가져오는 중' 표시를 지운다.
  const [importing, setImporting] = useState(0);
  const [localImports, setLocalImports] = useState<LocalAssetImport[]>([]);
  const onImportedRef = useRef(onImported);
  onImportedRef.current = onImported;
  const placements = useRef(new Map<string, { project: string; dir: string; place: (path: string) => void; current: () => boolean }>());
  const liveItems = useRef(localImports);
  liveItems.current = localImports;
  const [refresh, setRefresh] = useState(0);
  const syncContext = useRef<string>();
  const workspaceEpoch = useRef(0);
  useLayoutEffect(() => () => { workspaceEpoch.current++; }, [workspaceId]);
  const seen = useRef(new Map<string, string>());
  const finished = useRef(new Set<string>());
  useEffect(() => {
    let debounce: ReturnType<typeof setTimeout>;
    const refreshNow = () => {
      clearTimeout(debounce);
      setRefresh(value => value + 1);
    };
    const prune = () => setLocalImports(previous => previous.filter(item => item.current()));
    const accountChanged = () => { prune(); refreshNow(); };
    const storageChanged = (event: StorageEvent) => {
      if (event.key !== null && ![STORAGE_KEYS.authToken, STORAGE_KEYS.activeAccount, STORAGE_KEYS.hubLogoutAt].some(key => key === event.key)) return;
      prune();
      clearTimeout(debounce);
      debounce = setTimeout(refreshNow, 150);
    };
    window.addEventListener("focus", refreshNow);
    window.addEventListener(APP_EVENTS.accountUpdated, accountChanged);
    window.addEventListener(APP_EVENTS.authRequired, accountChanged);
    window.addEventListener("storage", storageChanged);
    return () => {
      clearTimeout(debounce);
      window.removeEventListener("focus", refreshNow);
      window.removeEventListener(APP_EVENTS.accountUpdated, accountChanged);
      window.removeEventListener(APP_EVENTS.authRequired, accountChanged);
      window.removeEventListener("storage", storageChanged);
    };
  }, []);
  useEffect(() => {
    const waits = localImports.flatMap(item => item.doneAt ? [Math.max(0, item.doneAt + 1000 - Date.now())] : []);
    if (!waits.length) return;
    const timer = setTimeout(() => setLocalImports(previous => previous.filter(item => !item.doneAt || Date.now() < item.doneAt + 1000)), Math.min(...waits));
    return () => clearTimeout(timer);
  }, [localImports]);
  useEffect(() => {
    let cancelled = false;
    const startedAt = Date.now();
    let timer: ReturnType<typeof setTimeout>;
    let active = false;
    let retryRead = true;
    let scope = captureSubmissionScope({ scope: "unknown", id: null, name: null });
    const poll = async () => {
      if (cancelled) return;
      if (!scope.isCurrent?.()) {
        scope = captureSubmissionScope({ scope: "unknown", id: null, name: null });
        setLocalImports(previous => previous.filter(item => item.current()));
        if (!scope.isCurrent?.()) { timer = setTimeout(() => void poll(), 2000); return; }
      }
      try {
        const result = await api.assetSyncStatus("full");
        if (cancelled) return;
        if (!scope.isCurrent?.()) { timer = setTimeout(() => void poll(), 500); return; }
        if (syncContext.current && result.context && syncContext.current !== result.context) {
          seen.current.clear(); finished.current.clear(); placements.current.clear();
          liveItems.current = []; setLocalImports([]);
        }
        syncContext.current = result.context;
        const previous = liveItems.current.filter(item => item.current());
        const byId = new Map(previous.map(item => [item.syncId, item]));
        const rows = result.destinations ?? [];
        active = rows.some(row => ["queued", "copying", "retrying"].includes(row.state));
        retryRead = false;
        const visibleIds = new Set(rows.map(row => row.sync_id));
        for (const id of seen.current.keys()) if (!visibleIds.has(id)) seen.current.delete(id);
        for (const id of finished.current) if (!visibleIds.has(id)) finished.current.delete(id);
        for (const id of placements.current.keys()) if (!visibleIds.has(id)) placements.current.delete(id);
        const next: LocalAssetImport[] = [];
        const completedProjects = new Set<string>();
        for (const row of rows) {
          const old = byId.get(row.sync_id);
          const observed = seen.current.get(row.sync_id) ?? old?.state;
          seen.current.set(row.sync_id, row.state);
          if (row.state === "ready" && (!observed || observed === "ready")) {
            if (old?.doneAt && Date.now() < old.doneAt + 1000) next.push(old);
            continue;
          }
          if (row.state !== "ready") finished.current.delete(row.sync_id);
          if (finished.current.has(row.sync_id)) continue;
          const match = /^asset:([^|]+)\|(.+)$/.exec(row.file_path ?? "");
          const type = row.media_type ?? old?.type ?? (match && referenceMediaTypeFromName(match[2]));
          if ((!match && !old) || !type) continue;
          const item: LocalAssetImport = {
            ...old, id: row.sync_id, syncId: row.sync_id, revision: row.revision, context: result.context,
            project: row.project_name, dir: row.relative_dir ?? old?.dir ?? "", localPath: match?.[2] ?? old!.localPath,
            sourceProject: match?.[1] ?? old?.sourceProject ?? "imports", name: row.original_name ?? old!.name,
            type, assetContentId: row.asset_content_id ?? old!.assetContentId, state: row.state,
            current: scope.isCurrent!, destinationValid: row.destination_valid !== false,
            errorCode: row.last_error_code,
          };
          const placement = placements.current.get(row.sync_id);
          if (placement && (!placement.current() || row.state === "registration_failed"
              || row.project_name !== placement.project || item.dir !== placement.dir)) placements.current.delete(row.sync_id);
          if (row.state === "ready") {
            item.doneAt = Date.now(); finished.current.add(row.sync_id);
            completedProjects.add(row.project_name);
            if (placement?.current() && row.target_name && row.project_name === placement.project && item.dir === placement.dir) {
              placement.place([row.relative_dir, row.target_name].filter(Boolean).join("/"));
              placements.current.delete(row.sync_id);
            }
          }
          next.push(item);
        }
        for (const item of previous) {
          if (item.state === "registration_failed" || (item.doneAt && Date.now() < item.doneAt + 1000)) {
            if (!next.some(row => row.id === item.id)) next.push(item);
          }
        }
        liveItems.current = next; setLocalImports(next);
        for (const targetProject of completedProjects) {
          await onImportedRef.current(targetProject);
          if (cancelled) return;
          if (!scope.isCurrent?.()) { timer = setTimeout(() => void poll(), 500); return; }
          flashMsg(t("보관했어요"));
        }
      } catch {
        // A failed first read after approval may hide a queued copy. Retry once even before seeing it.
        if (!cancelled && retryRead) {
          retryRead = false;
          timer = setTimeout(() => void poll(), 2000);
          return;
        }
      }
      if (!cancelled && active) timer = setTimeout(() => void poll(), Date.now() - startedAt < 10000 ? 500 : 2000);
    };
    void poll();
    return () => {
      cancelled = true; clearTimeout(timer);
    };
  }, [refresh, workspaceId]);
  const controlDestinations = async (action: "approve" | "retarget" | "remove", items: AssetDestinationSelection[], target?: AssetDestinationTarget, context = syncContext.current) => {
    if (!items.length || !context) return;
    const scope = captureSubmissionScope({ scope: "unknown", id: null, name: null });
    const epoch = workspaceEpoch.current;
    const current = () => scope.isCurrent?.() && epoch === workspaceEpoch.current && context === syncContext.current;
    const results: AssetDestinationResult["results"] = [];
    let worker: AssetDestinationResult["worker"] | undefined;
    let failed = false;
    for (let start = 0; start < items.length; start += 2000) {
      if (!current()) return;
      const batch = items.slice(start, start + 2000);
      let result: AssetDestinationResult;
      try {
        result = await api.controlAssetDestinations(action, context, batch, target, action === "retarget" ? workspaceId : undefined);
      } catch {
        // 응답이 없으면 적용 여부도 알 수 없으므로 다시 보내지 않는다.
        failed = true;
        break;
      }
      if (!current()) return;
      results.push(...result.results);
      if (!worker || !result.worker?.enabled) worker = result.worker;
      const removed = new Set(result.results.filter(item => item.result === "removed").map(item => item.sync_id));
      if (removed.size) {
        setLocalImports(previous => previous.map(item => removed.has(item.id) ? { ...item, state: "removed", doneAt: Date.now() } : item));
        removed.forEach(id => { finished.current.add(id); placements.current.delete(id); });
      }
      result.results.forEach(item => { if (item.canonical_sync_id) placements.current.delete(item.sync_id); });
      if (result.results.length !== batch.length) { failed = true; break; }
    }
    if (!current()) return;
    setRefresh(value => value + 1);
    if (!results.length && failed && items.length <= 2000) {
      flashMsg(t("보관 대기를 바꾸지 못했어요. 목록을 다시 확인하세요"));
      return;
    }
    const approved = results.filter(item => item.result === "approved").length;
    if (approved) {
      flashMsg(t("{n}장 보관을 예약했어요").replace("{n}", String(approved)));
      if (worker && !worker.enabled) flashMsg(t("복사 일꾼이 꺼져 있어 예약만 했어요. 일꾼이 켜져야 복사가 시작됩니다"));
    }
    const missing = results.filter(item => item.result === "rejected" && /destination_(changed|not_found|unavailable)/.test(item.code ?? "")).length;
    if (missing) flashMsg(t("{n}장은 폴더를 정하세요").replace("{n}", String(missing)));
    const internal = results.filter(item => item.result === "rejected" && item.code === "asset_destination_internal").length;
    if (internal) flashMsg(t("보관 대상을 내부 폴더로 바꿀 수 없어요"));
    const rejected = results.filter(item => item.result === "rejected").length;
    if (rejected > missing + internal) flashMsg(t("{n}장은 상태가 바뀌었거나 연결을 확인해야 합니다").replace("{n}", String(rejected - missing - internal)));
    if (results.some(item => item.code === "asset_destination_name_kept")) flashMsg(t("같은 파일의 기존 이름을 유지했어요"));
    if (failed || items.length > 2000) {
      const success = results.filter(row => ["approved", "retargeted", "removed"].includes(row.result)).length;
      const unchanged = results.length - success - rejected;
      flashMsg(t("성공 {ok} · 거절 {no} · 변경 없음 {same} · 미처리 또는 미확인 {left}")
        .replace("{ok}", String(success)).replace("{no}", String(rejected)).replace("{same}", String(unchanged))
        .replace("{left}", String(items.length - results.length)));
    }
    return worker ? { results, worker } : undefined;
  };
  // 올리는 중인 파일(자리·이름·크기·수정 시각) — 올라가는 동안 같은 파일을 다시 놓으면 서버가 이름을 _2 로 피해 사본이 생긴다(조작 규칙 39).
  //  내용이 아니라 파일 정보로 가린다. 다 올라간 뒤에 다시 놓는 것은 전처럼 받는다.
  const uploading = useRef(new Set<string>());
  const dropDepth = useRef(0);

  // 외부 파일 가져오기 대상만 감지한다. 내부 에셋 드래그는 원본을 '진짜 File' 로 실어(대화창 첨부용)
  //  dataTransfer 에 "Files" 가 잡히지만, 같은 폴더로 되-업로드(중복 생성)하면 안 되므로 제외한다.
  //  들일 폴더가 없으면(등록한 폴더가 없는 팀) 받지 않는다 — '현재 폴더로 가져오기'를 띄워 놓고 놓으면 아무 일도 없었다.
  const hasFiles = (event: DragEvent) =>
    !!project &&
    (acceptsAssetFiles(event.dataTransfer) || acceptsAssetGenerations(event.dataTransfer));

  const runImport = async (keys: string[], submit: () => Promise<AssetUploadResult>, targetDir: string, onPlaced?: AssetImportPlaced) => {
    if (!project || !keys.length) return;
    if (keys.some(key => uploading.current.has(key))) { void askNotice(t("이미 가져오는 중인 파일입니다.")); return; }
    const scope = captureSubmissionScope({ scope: "unknown", id: null, name: null });
    const startedAt = Date.now();
    keys.forEach(key => uploading.current.add(key));
    setImporting((count) => count + 1);
    try {
      const result = await submit();
      if (!scope.isCurrent?.()) return;
      const queued = result.queued ?? [];
      onPlaced?.(result.saved.map((path, index) => ({ path, index })));
      queued.forEach((item, index) => {
        if (item.sync_id && item.sync_state !== "registration_failed" && onPlaced) placements.current.set(item.sync_id, { project, dir: targetDir, current: scope.isCurrent!,
          place: path => onPlaced([{ path, index: result.saved.length + index }]) });
      });
      const local = queued.flatMap((item): LocalAssetImport[] => {
        const match = /^asset:imports\|([^/\\|]+)$/.exec(item.file_path);
        const type = match && referenceMediaTypeFromName(match[1]);
        if (!match || !type) return [];
        return [{ id: item.sync_id || `${project}|${targetDir}|${item.file_path}`, syncId: item.sync_id,
          project, dir: targetDir, localPath: match[1], name: item.name, type, startedAt,
          assetContentId: item.asset_content_id, state: item.sync_state, revision: item.revision, sourceProject: "imports", destinationValid: true, current: scope.isCurrent! }];
      });
      local.forEach(item => { if (item.syncId) { seen.current.set(item.syncId, item.state); finished.current.delete(item.syncId); } });
      if (local.length) setLocalImports(previous => [...new Map([
        ...previous.filter(item => item.current()), ...local,
      ].map(item => [item.id, item] as const)).values()]);
      setRefresh(value => value + 1);
      await onImported(project); // 트리·메타 새로고침을 가드된 경로로 위임(직접 setter 로 stale 반영/캐시 오염 방지)
      if (!scope.isCurrent?.()) return;
      const failed = queued.filter(item => item.sync_state === "registration_failed");
      if (failed.length) flashMsg(t("{n}건 로컬 저장됨 · 폴더 보관 예약 실패").replace("{n}", String(failed.length)));
      if (result.excluded_generations) flashMsg(t("{n}장은 이 PC에 원본이 없어 뺐습니다").replace("{n}", String(result.excluded_generations)));
      if (result.skipped.length) {
        void askNotice(
          `${result.saved.length}개 추가됨.\n미디어가 아니어서 제외: ${result.skipped.join(", ")}`,
        );
      }
    } catch (error) {
      if (!scope.isCurrent?.()) return;
      // 여러 개 중 뒤의 것이 실패해도 앞의 것은 이미 폴더에 있다 — 목록은 새로 본다(47회차).
      await Promise.resolve(onImported(project)).catch(() => undefined);
      if (!scope.isCurrent?.()) return;
      void askNotice(`가져오기 실패: ${error}\n앞의 파일은 저장됐을 수 있습니다 — 목록을 새로 고쳤습니다.`);
    } finally {
      for (const key of keys) uploading.current.delete(key);
      setImporting((count) => count - 1);
    }
  };

  const importFiles = async (incoming: File[], targetDir = dir, onPlaced?: AssetImportPlaced) => {
    const unique = new Map(incoming.map(file => [JSON.stringify([project, targetDir, file.name, file.size, file.lastModified]), file]));
    const fresh = [...unique].filter(([key]) => !uploading.current.has(key));
    if (!fresh.length) { if (incoming.length) void askNotice(t("이미 가져오는 중인 파일입니다.")); return; }
    return runImport(fresh.map(([key]) => key), () => api.uploadAssets(project, targetDir, fresh.map(([, file]) => file)), targetDir, onPlaced);
  };
  const importGenerations = async (incoming: string[], targetDir = dir, onPlaced?: AssetImportPlaced) => {
    const ids = [...new Set(incoming)];
    if (!ids.length) return;
    return runImport([JSON.stringify([project, targetDir, [...ids].sort()])],
      () => api.importAssetGenerations(project, targetDir, ids), targetDir, onPlaced);
  };

  const onZoneDragEnter = (event: DragEvent) => {
    if (!hasFiles(event)) return;
    event.preventDefault();
    dropDepth.current++;
    setDropActive(true);
  };

  const onZoneDragOver = (event: DragEvent) => {
    if (!hasFiles(event)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "copy";
  };

  const onZoneDragLeave = (event: DragEvent) => {
    if (!hasFiles(event)) return;
    dropDepth.current--;
    if (dropDepth.current <= 0) {
      dropDepth.current = 0;
      setDropActive(false);
    }
  };

  const onZoneDrop = (event: DragEvent) => {
    if (!hasFiles(event)) return;
    event.preventDefault();
    dropDepth.current = 0;
    setDropActive(false);
    const incoming = filesFromDataTransfer(event.dataTransfer);
    if (acceptsAssetFiles(event.dataTransfer)) { if (incoming.length) void importFiles(incoming); }
    else { const ids = assetDroppedGenerationIds(event.dataTransfer); if (ids.length) void importGenerations(ids); }
  };

  return {
    importFiles,
    importGenerations,
    controlDestinations,
    dropActive,
    importing: importing > 0,
    localImports: localImports.filter(item => item.current()),
    onZoneDragEnter,
    onZoneDragLeave,
    onZoneDragOver,
    onZoneDrop,
  };
}
