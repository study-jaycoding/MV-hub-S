import { captureOperationContext } from "../../app/operationContext";
import { getConnectionKey } from "../../lib/accountScope";
import { useCallback, useEffect, useRef, useState, useSyncExternalStore, type KeyboardEvent } from "react";
import { api } from "../../api";
import { ACCENT_PRESETS, FOLDER_TREE_THEMES, saveGpuMode, useGpuMode, type FolderTreeTheme, type Lang } from "../../lib/theme";
import { useEscapeClose } from "../../lib/useEscapeClose";
import { useOutsideMouseDown } from "../../lib/useOutsideMouseDown";
import { fsaSupported } from "../../lib/downloadDir";
import { fmtBackupWhen } from "../../lib/format";
import { useT } from "../../lib/i18n";
import type { AssetSyncStatus, AssetTransferSummary, ServerBackupVersion } from "../../lib/assetsApi";
import {
  startResolvePythonInstall,
  type ResolveConnectionStatus,
  type ResolveEnvironmentDiagnostics,
  type ResolveScriptStatus,
  type ResolvePanelPluginStatus,
} from "../../lib/resolveTransfer";
import {
  isReleaseUpdateRunning,
  updateBlockersText,
  releaseUpdateMessage,
  type ReleaseUpdateStatus,
} from "../../lib/releaseUpdate";
import { SettingsDescription } from "./SettingsDescription";
import { API_PAUSED_MESSAGE, getApiPause, subscribeApiPause } from "../../lib/http";
import { flashMsg } from "../../lib/flash";

const RESCAN_REFRESH_MS = 5000;
function transferScope() {
  const { accountNamespace, serverOrigin, authority } = captureOperationContext({ scope: "unknown", id: null, name: null });
  return JSON.stringify([accountNamespace, getConnectionKey(), serverOrigin, authority]);
}

const copyInProgress = (items: NonNullable<AssetSyncStatus['generation_destinations']>) =>
  items.some(item => ['waiting_result', 'preparing', 'copying', 'retrying'].includes(item.state));

// 공유 서버로 가지 못한 파일 — 다른 PC 에서만 깨져 보이므로 작성자가 알 곳이 여기뿐이다. 보낼 것이 없으면 줄이 없다.
export function AssetTransferLine({ onCount }: { onCount?: (waiting: number | null) => void } = {}) {
  const t = useT();
  const [summary, setSummary] = useState<AssetTransferSummary | null>(null);
  const [destinations, setDestinations] = useState<NonNullable<AssetSyncStatus['generation_destinations']>>([]);
  const [busy, setBusy] = useState(false);
  const aliveRef = useRef(true);
  // 자료 관리 맨 위 '전송 대기' 숫자(시안 v3) — 모르면 null
  const onCountRef = useRef(onCount);
  onCountRef.current = onCount;
  useEffect(() => { onCountRef.current?.(summary ? summary.waiting : null); }, [summary]);
  const load = useCallback(() => {
    const scope = transferScope();
    api.assetSyncStatus("full").then((status) => {
      if (aliveRef.current && scope === transferScope()) {
        setSummary(status.summary ?? null);
        setDestinations(status.generation_destinations ?? []);
      }
    }).catch(() => { // 옛 허브·허브 없음 — 줄을 그리지 않는다. 재검사·복사 중이면 한 번 실패해도 다음 조회를 건다(새 값이라야 아래 effect 가 다시 돈다)
      if (!aliveRef.current || scope !== transferScope()) return;
      setSummary((last) => (last?.rescanning ? { ...last } : last));
      setDestinations((last) => (copyInProgress(last) ? [...last] : last));
    });
  }, []);
  useEffect(() => {
    aliveRef.current = true;
    load();
    return () => {
      aliveRef.current = false;
    };
  }, [load]);
  useEffect(() => {
    if (!summary?.rescanning && !copyInProgress(destinations)) return undefined;
    const timer = window.setTimeout(load, RESCAN_REFRESH_MS);
    return () => window.clearTimeout(timer);
  }, [summary, destinations, load]);
  const unsendable = summary?.unsendable ?? 0;
  if (!summary || !(summary.waiting || summary.failed || summary.needs_check || unsendable || destinations.length)) return null;
  // 대기 수를 위(숫자 칸)에 넘기는 자리에서는 대기만 있을 때 줄을 또 그리지 않는다 — 손볼 것(실패·확인 필요·파일 없음)이 있을 때만
  if (onCount && !(summary.failed || summary.needs_check || unsendable || destinations.length)) return null;
  const retry = async () => {
    const scope = transferScope();
    setBusy(true);
    try {
      const status = await api.retryAssetSync();
      if (!aliveRef.current || scope !== transferScope()) return;
      setSummary(status.summary ?? null);
      setDestinations(status.generation_destinations ?? []);
    } catch {
      if (aliveRef.current && scope === transferScope()) flashMsg(t("다시 시도하지 못했습니다."));
    } finally {
      setBusy(false);
    }
  };
  const parts = [
    summary.waiting ? t("대기 {n}").replace("{n}", String(summary.waiting)) : "",
    summary.failed ? t("실패 {n}").replace("{n}", String(summary.failed)) : "",
    summary.needs_check ? t("확인 필요 {n}").replace("{n}", String(summary.needs_check)) : "",
    unsendable ? t("파일 없음 {n}").replace("{n}", String(unsendable)) : "",
  ].filter(Boolean);
  return (
    <div className="settings-row" aria-live="polite">
      <span title={[
        summary.needs_check ? t("프로젝트 역할이나 저장 위치가 없어 보내지 못한 파일입니다. 구성원과 프로젝트 저장 위치를 확인해 주세요.") : "",
        unsendable ? t("이 PC 에서 찾지 못해 보내지 못한 파일입니다. 파일을 되살리면 다시 시도로 보낼 수 있습니다.") : "",
      ].filter(Boolean).join(" ") || undefined}>
        {t("자료 전송")} · {parts.join(" · ")}
      </span>
      {destinations.length > 0 && <ul aria-label="생성 결과 폴더 복사">
        {destinations.map(item => <li key={item.id}>
          {item.generation_id} · {item.project_name}/{item.relative_dir} · {item.ready}/{item.total} · {
            ({ waiting_result: '생성 대기', preparing: '결과 준비', copying: '복사 중', ready: '완료', retrying: '재시도 대기', failed: '복사 실패', skipped: '중단' } as Record<string, string>)[item.state] ?? item.state}
          {item.state === 'retrying' && ['asset_root_unreachable', 'asset_root_check_busy'].includes(item.last_error ?? '') ? ' · 폴더 연결 확인 중' : ''}
          {item.ready > 0 && item.ready < item.total ? ' · 부분 완료' : ''}
        </li>)}
      </ul>}
      {(summary.failed > 0 || unsendable > 0 || destinations.some(item => ['failed', 'retrying'].includes(item.state))) && (
        <button className="settings-action ghost" onClick={retry} disabled={busy}>
          {t("다시 시도")}
        </button>
      )}
    </div>
  );
}

// 필터 테마 고르기 — 지금 값 단추를 누르면 아래로 목록이 펼쳐진다(흐름 안이라 설정 창에 잘리지 않는다). 고르면 바로 적용하고 닫는다.
function FolderTreeThemePicker({ value, onChange }: { value: FolderTreeTheme; onChange: (theme: FolderTreeTheme) => void }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const boxRef = useRef<HTMLDivElement>(null);
  const btnRef = useRef<HTMLButtonElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  useOutsideMouseDown(boxRef, () => setOpen(false), open);
  // 고르거나 Esc 로 닫으면 초점을 지금 값 단추로 돌려준다 — 목록과 함께 초점이 사라지면 다음 Tab 자리를 잃는다(2026-11-04 Codex 리뷰).
  //  Esc 는 맨 위 겹만 닫는다(lib/useEscapeClose) — 설정 창까지 닫히지 않는다.
  const close = () => { setOpen(false); btnRef.current?.focus(); };
  useEscapeClose(close, open, true, true);
  useEffect(() => {
    if (open) listRef.current?.querySelector<HTMLButtonElement>('[aria-selected="true"]')?.focus();
  }, [open]);
  const onListKey = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    event.preventDefault();
    const items = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="option"]')];
    const at = items.indexOf(document.activeElement as HTMLButtonElement);
    const down = event.key === "ArrowDown";
    items[at < 0 ? (down ? 0 : items.length - 1) : (at + (down ? 1 : items.length - 1)) % items.length]?.focus();
  };
  const current = FOLDER_TREE_THEMES.find((item) => item.key === value) ?? FOLDER_TREE_THEMES[0];
  return (
    <div className="tree-theme-pick" ref={boxRef}>
      <button ref={btnRef} type="button" className="tree-theme-btn" aria-haspopup="listbox" aria-expanded={open}
        onClick={() => setOpen((was) => !was)}>
        <span>{t(current.label)}</span>
        <span className="tree-theme-caret" aria-hidden="true">⌄</span>
      </button>
      {open && (
        <div ref={listRef} className="sl-dropdown tree-theme-list" role="listbox" aria-label={t("필터 테마")} onKeyDown={onListKey}>
          {FOLDER_TREE_THEMES.map((item) => (
            <button key={item.key} type="button" role="option" aria-selected={item.key === value}
              className={"sl-dd-item" + (item.key === value ? " sel" : "")}
              onClick={() => { onChange(item.key); close(); }}>
              <span>{t(item.label)}</span>
              <small>{t(item.hint)}</small>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

export function AppearanceSettingsSection({
  accent,
  lang,
  reduceMotion,
  treeTheme,
  onAccent,
  onLang,
  onReduceMotion,
  onTreeTheme,
}: {
  accent: string;
  lang: Lang;
  reduceMotion: boolean;
  treeTheme: FolderTreeTheme;
  onAccent: (hex: string) => void;
  onLang: (lang: Lang) => void;
  onReduceMotion: (value: boolean) => void;
  onTreeTheme: (theme: FolderTreeTheme) => void;
}) {
  const t = useT();
  const gpuMode = useGpuMode();
  const isCustom = !ACCENT_PRESETS.some((preset) => preset.hex.toLowerCase() === accent.toLowerCase());
  return (
    <>
      <section className="settings-section">
        <h4>{t("강조색")}</h4>
        <div className="accent-swatches">
          {ACCENT_PRESETS.map((preset) => (
            <button
              key={preset.key}
              className={"accent-swatch" + (accent === preset.hex ? " on" : "")}
              style={{ background: preset.hex }}
              title={preset.name}
              onClick={() => onAccent(preset.hex)}
            >
              {accent === preset.hex && <span className="accent-check">✓</span>}
            </button>
          ))}
          <label
            className={"accent-swatch accent-custom" + (isCustom ? " on" : "")}
            title="커스텀 색 선택"
            style={isCustom ? { background: accent } : undefined}
          >
            <input type="color" value={accent} onChange={(e) => onAccent(e.target.value)} />
            <span className="accent-check">{isCustom ? "✓" : "＋"}</span>
          </label>
        </div>
        <SettingsDescription summary={t("강조색을 바로 적용하고 다음 접속에도 유지합니다.")} />
      </section>

      <section className="settings-section">
        <h4>{t("언어 · Language")}</h4>
        <div className="lang-toggle">
          <button className={lang === "ko" ? "on" : ""} onClick={() => onLang("ko")}>
            한글
          </button>
          <button className={lang === "en" ? "on" : ""} onClick={() => onLang("en")}>
            English
          </button>
        </div>
        <SettingsDescription summary={t("화면 언어를 선택하고 자동 저장합니다.")}>
          <p>{t("영어 UI 번역은 순차적으로 적용되고 있습니다.")}</p>
        </SettingsDescription>
      </section>

      <section className="settings-section">
        <h4>{t("모션")}</h4>
        <div className="lang-toggle">
          <button className={!reduceMotion ? "on" : ""} onClick={() => onReduceMotion(false)}>
            ON
          </button>
          <button className={reduceMotion ? "on" : ""} onClick={() => onReduceMotion(true)}>
            OFF
          </button>
        </div>
        <SettingsDescription summary={t("카드 장식 애니메이션을 켜거나 끕니다.")}>
          <p>{t("ON은 최종 카드에 마우스를 올릴 때 지나가는 빛과 '생성 중' 표시의 움직임을 재생하고, OFF는 이 움직임을 멈춥니다.")}</p>
        </SettingsDescription>
      </section>

      <section className="settings-section">
        <h4>{t("GPU 모드")}</h4>
        <div className="lang-toggle">
          <button className={gpuMode ? "on" : ""} onClick={() => saveGpuMode(true)}>
            ON
          </button>
          <button className={!gpuMode ? "on" : ""} onClick={() => saveGpuMode(false)}>
            OFF
          </button>
        </div>
        <SettingsDescription summary={t("캔버스를 GPU로 가볍게 그립니다.")}>
          <p>{t("ON이면 캔버스를 GPU로 그리고, OFF면 기존 방식으로 그립니다.")}</p>
          <p>{t("GPU로 그리면 카드가 많아도 줌·이동·끌기가 가볍습니다. 바꾸면 열린 캔버스에 바로 적용되고, GPU를 쓸 수 없는 PC에서는 기존 방식으로 돌아갑니다.")}</p>
        </SettingsDescription>
      </section>

      <section className="settings-section">
        <h4>{t("필터 테마")}</h4>
        <FolderTreeThemePicker value={treeTheme} onChange={onTreeTheme} />
        <SettingsDescription summary={t("사이드바 폴더 트리 모양을 고릅니다.")} />
      </section>
    </>
  );
}

export function DownloadLocationSection({
  dlDir,
  dlErr,
  onPickDir,
  onClearDir,
}: {
  dlDir: string | null;
  dlErr: string;
  onPickDir: () => void;
  onClearDir: () => void;
}) {
  const t = useT();
  return (
    <section className="settings-section">
      <h4>{t("다운로드 위치")}</h4>
      {fsaSupported() ? (
        <>
          <div className="settings-row">
            <button className="settings-action" onClick={onPickDir}>
              {dlDir ? t("다운로드 폴더 위치 변경") : t("다운로드 폴더 위치 선택")}
            </button>
            {dlDir && (
              <button className="settings-action ghost" onClick={onClearDir}>
                {t("해제")}
              </button>
            )}
          </div>
          <SettingsDescription
            summary={
              dlDir
                ? `${t("선택된 폴더")}: ${dlDir}`
                : t("다운로드할 기본 폴더를 선택합니다.")
            }
          >
            <p>
              {dlDir
                ? t("다운로드 파일을 선택한 폴더에 바로 저장합니다.")
                : t("폴더를 정하지 않으면 브라우저의 기본 다운로드 위치를 사용합니다.")}
            </p>
          </SettingsDescription>
        </>
      ) : (
        <SettingsDescription summary={t("현재 접속에서는 다운로드 폴더를 직접 지정할 수 없습니다.")}>
          <p>{t("localhost 또는 HTTPS로 접속하거나 브라우저 다운로드 설정을 사용하세요.")}</p>
        </SettingsDescription>
      )}
      {dlErr && <p className="settings-hint" style={{ color: "#f5a623" }}>{dlErr}</p>}
    </section>
  );
}

// 공유 서버 자동 백업 상태 이름 — 메타데이터 칸과 설정 '자료 관리' 묶음 제목 밑 줄이 같이 쓴다.
export const BACKUP_STATE_LABELS: Record<string, string> = {
  waiting_for_backup: "첫 자동 백업 대기",
  waiting_for_data: "작업 데이터 대기",
  pending: "전송 대기",
  uploading: "전송 중",
  success: "정상",
  login_required: "로그인 대기",
  failed: "재시도 대기",
  server_update_required: "서버 업데이트 필요",
};

// 설정 '자료 관리' ② 백업의 하위 칸 '다른 PC·서버에서 가져오기' — 옛 '메타데이터' 칸. [서버 백업 가져오기] = 옛
//  [메타데이터 동기화](하는 일·확인·재로그인 그대로, 저장 통합 설계 §4-5 Jay 확정 — 이름만 쉽게).
export function MetadataContinuitySection({
  dbBusy,
  serverBackups,
  serverBackupsLoading,
  metadataSyncTarget,
  metadataSyncTargetState,
  onLoadServerBackups,
  onServerRestore,
}: {
  dbBusy: boolean;
  serverBackups: ServerBackupVersion[] | null;
  serverBackupsLoading: boolean;
  metadataSyncTarget: ServerBackupVersion | null;
  metadataSyncTargetState: "loading" | "ready" | "empty" | "error";
  onLoadServerBackups: () => void;
  onServerRestore: (backup: ServerBackupVersion) => void;
}) {
  const t = useT();
  const formatBytes = (size: number) =>
    size >= 1024 * 1024
      ? `${(size / 1024 / 1024).toFixed(1)} MB`
      : `${Math.max(1, Math.round(size / 1024))} KB`;
  const syncTargetText = metadataSyncTargetState === "loading"
    ? "가져올 백업을 확인하는 중"
    : metadataSyncTargetState === "error"
      ? "가져올 백업을 확인하지 못했습니다."
      : metadataSyncTargetState === "empty" || !metadataSyncTarget
        ? "가져올 서버 백업이 없습니다."
        : `가져올 것: ${metadataSyncTarget.device?.device_name || "알 수 없는 PC"} · ${
          fmtBackupWhen(metadataSyncTarget.created_at, metadataSyncTarget.mtime)
        } · 앱 ${metadataSyncTarget.app_version || "—"}`;
  return (
    <div className="settings-subblock">
      <h6>{t("다른 PC·서버 백업 고르기")}</h6>
      {/* [서버 백업 가져오기] 주 단추는 자료 관리 맨 위 단추 줄에 있다(시안 v3) — 여기는 고를 대상과 버전 목록 */}
      <SettingsDescription summary={syncTargetText}>
        <p>{t("자동 백업은 서버로 올리기만 하며 로컬 작업을 자동으로 덮어쓰지 않습니다.")}</p>
        <p>{t("가져오기 전 백업 날짜와 PC를 확인하며, 적용 전 현재 DB를 안전하게 보관합니다.")}</p>
        <button className="settings-action ghost" onClick={onLoadServerBackups} disabled={dbBusy || serverBackupsLoading}>
          {serverBackupsLoading ? "확인 중" : serverBackups === null ? "백업 버전 선택" : "백업 목록 닫기"}
        </button>
        {serverBackups !== null && (
          <div className="metadata-backup-list" aria-label="서버 메타데이터 백업 목록">
            {serverBackups.length === 0 ? (
              <p className="metadata-backup-empty">적용할 서버 백업이 없습니다.</p>
            ) : (
              serverBackups.map((backup) => {
                const summary = backup.summary || {};
                const created = fmtBackupWhen(backup.created_at, backup.mtime);
                const label = backup.is_current
                  ? "현재"
                  : backup.branch_status === "conflict"
                    ? "다른 PC 버전"
                    : "이전";
                return (
                  <article className="metadata-backup-item" key={backup.backup_set_id || backup.name}>
                    <div className="metadata-backup-main">
                      <div>
                        <b>{backup.device?.device_name || "알 수 없는 PC"}</b>
                        <span className={`metadata-backup-badge is-${backup.branch_status || "history"}`}>
                          {label}
                        </span>
                      </div>
                      <span>{created} · {formatBytes(backup.size)} · 앱 {backup.app_version || "—"}</span>
                      <span>
                        생성물 {summary.generations ?? 0} · 태그 {summary.tags ?? 0} · 캔버스 {summary.canvases ?? 0}
                        {summary.timelines !== undefined && ` · 편집 백업 ${summary.timelines}`}
                        {` · 에셋 ${summary.assets ?? 0}`}
                      </span>
                    </div>
                    <button
                      className="settings-action"
                      onClick={() => onServerRestore(backup)}
                      disabled={dbBusy}
                    >
                      이 데이터 적용
                    </button>
                  </article>
                );
              })
            )}
          </div>
        )}
      </SettingsDescription>
    </div>
  );
}

/** 자료 관리 맨 위의 [서버 백업 가져오기] — 하는 일·확인·재로그인은 옛 [메타데이터 동기화] 그대로(저장 통합 설계 §4-5). */
export function ServerBackupSyncButton({ dbBusy, loading, onSync }: { dbBusy: boolean; loading: boolean; onSync: () => void }) {
  const t = useT();
  return (
    <button className="settings-action metadata-sync-primary" onClick={onSync} disabled={dbBusy || loading}>
      {dbBusy ? t("가져오는 중") : loading ? t("확인 중") : t("서버 백업 가져오기")}
    </button>
  );
}

// '파일로 챙기기' 의 DB 파일 주고받기 — 옛 '메타데이터' 칸의 고급 접기를 그대로 옮겼다(동작 같음).
export function DbFileTransfer({
  dbBusy,
  onImportDb,
}: {
  dbBusy: boolean;
  onImportDb: (file: File | null | undefined) => void;
}) {
  const apiPaused = !!useSyncExternalStore(subscribeApiPause, getApiPause);
  return (
    <div className="settings-subblock">
      <h6>서버 없이 파일로 직접 주고받기</h6>
      <div className="settings-row">
      <a
        className="settings-action"
        // 링크는 fetch 관문을 지나지 않는다 — 다른 탭 로그아웃 뒤 멈춘 동안엔 주소를 떼어 우클릭 '새 탭에서 열기'로도 못 연다(Jay 결정 4B·E9)
        href={apiPaused ? undefined : "/api/db/export"}
        download="MV-hub-mydb.db"
        aria-disabled={apiPaused || undefined}
        onClick={() => {
          if (apiPaused) flashMsg(API_PAUSED_MESSAGE);
        }}
      >
        내 DB 내보내기
      </a>
      <label className={"settings-action" + (dbBusy ? " is-busy" : "")}>
        {dbBusy ? "가져오는 중" : "DB 가져오기 (통째 교체)"}
        <input
          type="file"
          accept=".db,application/octet-stream"
          style={{ display: "none" }}
          disabled={dbBusy}
          onChange={(e) => {
            const file = e.target.files?.[0];
            e.target.value = "";
            onImportDb(file);
          }}
        />
      </label>
      </div>
      <p>
        ⚠️ 가져오기는 <b>현재 로컬 DB를 통째로 덮어씁니다</b>(현재 DB는 자동 백업). 보통
        작업자=1PC라 한 번에 한 PC에서만 쓰세요.
      </p>
    </div>
  );
}

function PanelPluginLine({ status, busy, error, onInstall }: {
  status: ResolvePanelPluginStatus | null; busy: boolean; error: string; onInstall?: () => void;
}) {
  const t = useT();
  const deferred = status?.last_attempt && ["deferred", "permission_denied"].includes(status.last_attempt.state)
    && ["outdated", "not_installed"].includes(status.state) ? status.last_attempt : null;
  const state = deferred?.state || status?.state;
  if (state === "release_disabled") return null;
  const changedDate = status?.changed_at ? new Date(status.changed_at) : null;
  const changedAt = changedDate && !Number.isNaN(changedDate.getTime()) ? changedDate.toLocaleString() : status?.changed_at;
  // 상태 알약(짧게) + 밑 줄(평소엔 하는 일, 손볼 일이 있으면 그 까닭) — 설치 목록의 한 줄(Jay 2026-11-16 시안 v3)
  const description = t("리졸브 안에 여는 MV 창");
  let pill = t("확인 중"), tone = "off", sub = description;
  switch (state) {
    case "up_to_date": pill = t("설치됨"); tone = "on"; sub = [description, status?.installed_version].filter(Boolean).join(" · "); break;
    case "outdated": pill = t("옛 판"); tone = "warn"; break;
    case "not_installed": pill = t("설치 안 됨"); break;
    case "deferred": pill = t("다시 설치 대기"); tone = "warn"; sub = `${t("다음 시작 때 다시 설치")} — ${deferred?.reason || status?.reason || ""}`; break;
    case "permission_denied": pill = t("권한 없음"); tone = "warn"; sub = `${t("권한이 없습니다 — 관리자가 폴더 권한을 열어야 합니다")} (${status?.path})`; break;
    case "busy": pill = t("설치 중"); sub = t("다른 설치가 진행 중"); break;
    case "damaged": pill = t("망가짐"); tone = "warn"; sub = `${t("망가진 설치 — 보존본")} (${status?.backup_path || status?.path})`; break;
    case "newer_installed": pill = t("더 새 판"); tone = "warn"; sub = `${t("더 새 판")} ${status?.installed_version} ${t("이 깔려 있어 그대로 둡니다")} (${t("이 앱")} ${status?.bundled_version}) — ${t("설치로 맞추기")}`; break;
    case "foreign": pill = t("손대지 않음"); tone = "warn"; sub = `${t("MV가 깐 것이 아닌 폴더가 있어 손대지 않았습니다")} (${status?.path})`; break;
    case "no_resolve": pill = t("리졸브 없음"); sub = t("리졸브가 없는 PC"); break;
  }
  const installed = ["up_to_date", "outdated", "newer_installed", "damaged"].includes(state || "");
  // 설치 시각 안내는 좁은 글 칸이 아니라 줄 아래 전체 폭에(실제 앱 화면에서 줄이 길게 늘어졌다)
  return <div className="settings-resolve-panel-plugin">
    <div className="settings-install-row">
      <div className="settings-install-text">
        <span className="settings-install-name">MV Resolve</span>
        <span className="settings-install-sub">{error || sub}</span>
      </div>
      <span className={`settings-pill is-${error ? "warn" : tone}`}>{error ? t("확인 못 함") : pill}</span>
      {onInstall && <button className="settings-action settings-action-sm" onClick={onInstall}
        disabled={busy || ["busy", "foreign", "no_resolve"].includes(state || "")}>{busy ? t("설치 중") : t(installed ? "다시 설치" : "설치")}</button>}
    </div>
    {!error && state === "up_to_date" && changedAt && <p className="settings-install-note">{t("설치 파일을 바꿨습니다")} ({changedAt}) — {t("그 뒤 리졸브를 다시 켜지 않았다면 다시 켜야 적용됩니다")}</p>}
  </div>;
}

export function ResolveScriptSettingsSection({
  selectionFollow,
  onSelectionFollowChange,
  status,
  connection,
  diagnostics,
  connectionBusy,
  busy,
  msg,
  onInstall,
  onRefreshConnection,
  onRecheckConnection,
  panelPlugin = null,
  panelPluginBusy = false,
  panelPluginError = "",
  onInstallPanelPlugin,
}: {
  selectionFollow: boolean;
  onSelectionFollowChange: (enabled: boolean) => void;
  status: ResolveScriptStatus | null;
  connection: ResolveConnectionStatus | null;
  diagnostics: ResolveEnvironmentDiagnostics | null;
  connectionBusy: boolean;
  busy: boolean;
  msg: string;
  onInstall: () => void;
  onRefreshConnection: () => void;
  /** 연결 상태만 다시 묻는다(진단보다 가볍다) — 없으면 [다시 확인]을 그리지 않는다 */
  onRecheckConnection?: () => void;
  panelPlugin?: ResolvePanelPluginStatus | null;
  panelPluginBusy?: boolean;
  panelPluginError?: string;
  onInstallPanelPlugin?: () => void;
}) {
  const [pythonInstallBusy, setPythonInstallBusy] = useState(false);
  const [pythonInstallMsg, setPythonInstallMsg] = useState("");
  const handlePythonInstall = async () => {
    setPythonInstallBusy(true);
    setPythonInstallMsg("공식 설치 파일을 준비하는 중 (최초 1회 약 25MB 다운로드)");
    try {
      const result = await startResolvePythonInstall();
      setPythonInstallMsg(result.message);
    } catch (error) {
      const known = error as { detail?: string; message?: string };
      setPythonInstallMsg(known.detail || known.message || "Python 설치를 시작하지 못했습니다.");
    } finally {
      setPythonInstallBusy(false);
    }
  };
  const activeInstallation = status?.installations?.find((installation) => installation.installed);
  const exporterCurrent = activeInstallation?.installed_version || status?.installed_version;
  const importerCurrent = activeInstallation?.importer_version;
  const exporterBundled = status?.bundled_version;
  const importerBundled = status?.importer_bundled_version;
  const currentVersions = `내보내기 ${exporterCurrent ? `v${exporterCurrent}` : "미설치"} · 가져오기 ${importerCurrent ? `v${importerCurrent}` : "미설치"}`;
  const bundledVersions = `내보내기 ${exporterBundled ? `v${exporterBundled}` : "확인 불가"} · 가져오기 ${importerBundled ? `v${importerBundled}` : "확인 불가"}`;
  const versionChanges = [
    exporterCurrent !== exporterBundled
      ? `내보내기 ${exporterCurrent ? `v${exporterCurrent}` : "미설치"} → ${exporterBundled ? `v${exporterBundled}` : "확인 불가"}`
      : "",
    importerCurrent !== importerBundled
      ? `가져오기 ${importerCurrent ? `v${importerCurrent}` : "미설치"} → ${importerBundled ? `v${importerBundled}` : "확인 불가"}`
      : "",
  ].filter(Boolean).join(" · ");
  const stateText = status
    ? status.up_to_date
      ? `Resolve 도구 2개 설치됨 · ${bundledVersions}`
      : status.installed
        ? `Resolve 도구 업데이트 필요 · ${versionChanges || `${currentVersions} · 최신 파일로 교체 필요`}`
        : "Resolve 가져오기·내보내기 도구가 아직 설치되지 않았습니다."
    : "설치 상태를 확인하는 중";
  // 맨 위 연결 상태 상자(Jay 2026-11-16 시안 v3) — 늘 보인다("실시간 정보는 접기 밖").
  const connected = !connectionBusy && !!connection?.connected;
  const connectionWord = connectionBusy ? "확인하는 중" : connected ? "연결됨" : connection?.message || "연결 상태를 아직 모릅니다";
  const [scriptPill, scriptTone] = !status ? ["확인 중", "off"] : status.up_to_date ? ["설치됨", "on"] : status.installed ? ["업데이트 필요", "warn"] : ["설치 안 됨", "off"];
  return (
    <section className="settings-section">
      <h4>DaVinci Resolve</h4>
      <div className={"settings-conn" + (connected ? " is-on" : "")} aria-live="polite">
        <p className="settings-conn-head"><span className="settings-conn-dot" aria-hidden="true" />{connectionWord}</p>
        {connected && (connection?.project_name || connection?.resolve_version) && (
          <p className="settings-conn-lines">
            {connection?.project_name && <>프로젝트 <b>{connection.project_name}</b></>}
            {connection?.project_name && connection?.resolve_version && <br />}
            {connection?.resolve_version && <>프로그램 <b>{connection.resolve_product || "DaVinci Resolve"} {connection.resolve_version}</b></>}
          </p>
        )}
        <div className="settings-row">
          {onRecheckConnection && (
            <button className="settings-action settings-action-sm" onClick={onRecheckConnection} disabled={connectionBusy}>다시 확인</button>
          )}
          <button className="settings-action settings-action-sm" onClick={onRefreshConnection} disabled={connectionBusy}>
            {connectionBusy ? "확인 중" : "Resolve 진단"}
          </button>
        </div>
      </div>
      {diagnostics && (
        <div className={`resolve-diagnostics is-${diagnostics.status}`}>
          <p className="resolve-diagnostics-summary">{diagnostics.summary}</p>
          <div className="resolve-diagnostics-list">
            {diagnostics.checks.map((check) => (
              <div className="resolve-diagnostic-row" key={check.key}>
                <span className={`resolve-diagnostic-state is-${check.state}`} aria-hidden="true" />
                <span className="resolve-diagnostic-label">{check.label}</span>
                <span className="resolve-diagnostic-message" title={check.detail || undefined}>
                  {check.message}
                </span>
              </div>
            ))}
          </div>
          {!!diagnostics.recommendations.length && (
            <ul className="resolve-diagnostics-actions">
              {diagnostics.recommendations.map((recommendation) => (
                <li key={recommendation}>{recommendation}</li>
              ))}
            </ul>
          )}
          {diagnostics.connection.status === "python_incompatible" && (
            <div className="resolve-python-install">
              <button
                className="settings-action"
                onClick={handlePythonInstall}
                disabled={pythonInstallBusy}
              >
                {pythonInstallBusy ? "설치 준비 중" : "Python 자동 설치"}
              </button>
              {pythonInstallMsg && (
                <p className="resolve-python-install-msg">{pythonInstallMsg}</p>
              )}
            </div>
          )}
        </div>
      )}

      <h5 className="settings-mini-title">설치</h5>
      <div className="settings-install-list">
        <PanelPluginLine status={panelPlugin} busy={panelPluginBusy} error={panelPluginError} onInstall={onInstallPanelPlugin} />
        <div className="settings-install-row" data-install="script">
          <div className="settings-install-text">
            <span className="settings-install-name">Script</span>
            <span className="settings-install-sub">Resolve 메뉴의 클립 보내기·가져오기</span>
          </div>
          <span className={`settings-pill is-${scriptTone}`}>{scriptPill}</span>
          <button className="settings-action settings-action-sm" onClick={onInstall} disabled={busy}>
            {busy ? "설치 중" : status?.installed ? "다시 설치" : "설치"}
          </button>
        </div>
      </div>
      {/* MV Resolve 줄에 설치 시각 안내가 있으면 같은 뜻의 공통 안내는 뺀다 */}
      {(msg || !(panelPlugin?.state === "up_to_date" && panelPlugin.changed_at && !panelPluginError)) && (
        <p className="settings-hint">{msg || "설치 파일이 바뀌면 리졸브를 다시 켜야 적용됩니다."}</p>
      )}

      <label className="settings-switch">
        <input type="checkbox" role="switch" checked={selectionFollow}
          onChange={(event) => onSelectionFollowChange(event.target.checked)}
          aria-describedby="resolve-follow-help" />
        <span className="settings-switch-track" aria-hidden="true" />
        실시간 체크
      </label>
      <p className="settings-hint" id="resolve-follow-help">
        켜면 Resolve 에서 고른 생성물의 캔버스와 결과 창을 자동으로 엽니다. 끄면 이미 열린 생성 결과 창 안에서만 표시합니다.
      </p>

      <details className="settings-adv">
        <summary>설치 경로 · 진단 상세</summary>
        <p>{stateText}</p>
        {diagnostics && (
          <>
            <p>Windows 계정 · {diagnostics.environment.windows_user}</p>
            <p>
              MV Hub Python · {diagnostics.environment.mvhub_python.version} · {diagnostics.environment.mvhub_python.bits}비트
              <br />{diagnostics.environment.mvhub_python.path}
            </p>
            {!!diagnostics.environment.resolve_installations.length && (
              <p>Resolve · {diagnostics.environment.resolve_installations[0].executable}</p>
            )}
            {!!diagnostics.environment.api.existing_module_paths.length && (
              <p>API · {diagnostics.environment.api.existing_module_paths[0]}</p>
            )}
            {diagnostics.environment.api.library_path && (
              <p>DLL · {diagnostics.environment.api.library_path}</p>
            )}
          </>
        )}
        {status?.installations?.length
          ? status.installations.map((installation) => (
              <p key={installation.scope} className="resolve-script-path" title={installation.path}>
                {installation.scope === "all_users" ? "모든 사용자" : "현재 사용자"}: {" "}
                {installation.up_to_date
                  ? "가져오기·내보내기 설치됨"
                  : installation.installed
                    ? "업데이트 필요"
                    : "설치 안 됨"}
                {" · "}{installation.path}
                {installation.importer_path && (
                  <><br />가져오기 도구 · {installation.importer_path}</>
                )}
              </p>
            ))
          : status?.path && (
              <p className="resolve-script-path" title={status.path}>{status.path}</p>
            )}
        {!!status?.warnings?.length && <p>설치 참고: {status.warnings[0]}</p>}
        <p>
          설치 후 Resolve를 완전히 종료했다가 다시 실행하세요. 자동 연결은 Resolve 환경설정의
          External scripting using을 Local로 설정해야 합니다.
        </p>
      </details>
    </section>
  );
}

export function ReleaseUpdateSettingsSection({
  status,
  busy,
  msg,
  onRefresh,
  onUpdate,
  onForceUpdate,
}: {
  status: ReleaseUpdateStatus | null;
  busy: boolean;
  msg: string;
  onRefresh: () => void;
  onUpdate: () => void;
  onForceUpdate: () => void; // 진행 중 검사 건너뛰기(더보기 안 — 오류 잔여 카드로 막힐 때)
}) {
  const running = busy || isReleaseUpdateRunning(status?.state);
  const releaseInstall = status?.install_mode === "release";
  const active = status?.active_total || 0;
  // 원격 접수 뒤 추적은 복구하고, 제출·파일 저장·로컬 실행만 완료를 기다린다.
  const busyText = updateBlockersText(status);
  // 실행기(bat)가 기록하는 전체 진행률 — 버튼·문구에 함께 보여 멈춘 건지 진행 중인지 구분되게.
  const pct = typeof status?.percent === "number" ? Math.min(100, status.percent) : null;
  const pctText = running && pct !== null ? ` ${pct}%` : "";
  const updateAvailable = Boolean(
    status?.latest_version && status.latest_version !== status.current_version,
  );
  // 설치 대상은 공개본이다 — 공지 전 후보를 쓰던 PC 에서는 지금보다 옛 판일 수 있다(날짜형 판은 문자열 순서 = 시각 순서).
  const dated = /^\d{4}\.\d{2}\.\d{2}-\d{4}$/;
  const olderPublic = Boolean(
    updateAvailable && status && dated.test(status.latest_version || "") && dated.test(status.current_version || "")
      && (status.latest_version || "") < (status.current_version || ""),
  );
  // 서버 문구가 '최신 버전입니다.' 뿐이면 버전 줄에 합친다 — 같은 말을 두 줄로 보이지 않게(시안 v3 '최신 버전입니다 · 판').
  const serverText = msg || releaseUpdateMessage(status);
  const upToDateOnly = !updateAvailable && serverText === "최신 버전입니다.";
  const versionText = status
    ? updateAvailable
      ? olderPublic
        ? `현재 ${status.current_version} → 공개본 ${status.latest_version}(지금보다 옛 판)`
        : `새 버전 ${status.latest_version} · 지금 ${status.current_version || "미확인"}`
      : upToDateOnly
        ? `최신 버전입니다 · ${status.current_version || "미확인"}`
        : `현재 버전 ${status.current_version || "미확인"}`
    : "버전을 확인하는 중";
  // 단추 하나(Jay 2026-11-16 시안 v3): 'MV Hub Update' — 새 버전이 있으면 라임에 그 판, 없으면 회색.
  const actionText = running
    ? status?.state === "restarting"
      ? `프로그램 다시 시작 중${pctText}`
      : `업데이트 중${pctText}`
    : releaseInstall && active > 0
      ? `${busyText} 완료 후 업데이트`
      : status?.can_update && status.latest_version
        ? `MV Hub Update · ${status.latest_version}`
        : "MV Hub Update";

  return (
    <section className="settings-section settings-update">
      <div className="settings-row">
        <button
          className={
            "settings-action release-update-action" +
            (status?.can_update ? " is-update-available" : "") +
            (running ? " is-busy" : "")
          }
          onClick={onUpdate}
          disabled={!status?.can_update || running || active > 0}
        >
          {actionText}
        </button>
        {/* 다시 확인 = 새로 고침 아이콘 단추(Jay 2026-11-06 시안 E) — 32px 정사각·16px 아이콘, 이름은 title·aria-label 로 */}
        <button className="settings-action ghost release-update-refresh" onClick={onRefresh} disabled={running}
          title="다시 확인" aria-label="다시 확인">
          <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="2"
            strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M21 12a9 9 0 1 1-2.64-6.36" />
            <path d="M21 3v6h-6" />
          </svg>
        </button>
      </div>
      {/* 실시간 정보(버전·진행 메시지·대기 경고)는 접기 밖 캡션에 상시 표시(Jay 규칙). */}
      <SettingsDescription
        summary={
          <>
            {versionText}
            {status?.candidate_version && (
              <>
                <br />
                새 후보 v{status.candidate_version} — 관리자 창 업데이트 탭에서 공지하면 설치할 수 있습니다.
              </>
            )}
            {serverText && !upToDateOnly && (
              <>
                <br />
                {serverText}
              </>
            )}
            {releaseInstall && active > 0 && (
              <>
                <br />
                <span style={{ color: "#f5a623" }}>
                  진행 중인 작업({busyText})이 끝나기 전에는 업데이트하지 않습니다.
                </span>
              </>
            )}
          </>
        }
      >
        <p>
          {releaseInstall
            ? "검증된 릴리스를 설치한 뒤 MV Hub를 자동으로 다시 시작합니다. 작업 파일과 로컬 DB는 유지됩니다."
            : "공유 서버 설치본은 update_git.bat으로 업데이트합니다."}
        </p>
        {releaseInstall && (
          <>
            <p>
              원격에 접수된 생성은 업데이트 뒤 이어서 확인합니다. 업로드·생성 제출·결과 저장과
              ComfyUI·Resolve 작업은 안전한 시점까지 기다립니다. 아래 강제 업데이트는 이 검사를
              건너뛰므로 작업이 중단될 수 있습니다.
            </p>
            <button
              className="settings-action ghost"
              onClick={onForceUpdate}
              disabled={running}
            >
              ⚠ 강제 업데이트 (진행 중 검사 건너뛰기)
            </button>
          </>
        )}
      </SettingsDescription>
    </section>
  );
}
