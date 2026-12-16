import { useContext, useEffect, useState } from "react";
import { mvboardApi, mvboardStateText, useMvboardStatus } from "../../lib/mvboard";
import { SettingsFoldOpen } from "./SettingsFold";

export function MvboardSettings({ onSummary }: { onSummary?: (text: string) => void }) {
  const [busy, setBusy] = useState(false);
  const open = useContext(SettingsFoldOpen);
  const { status, error } = useMvboardStatus(open ? "full" : "local", busy);
  const { status: sourceStatus, error: sourceError } = useMvboardStatus(open ? null : "source");
  const published = open ? status : sourceStatus;
  const [message, setMessage] = useState("");
  const progress = status?.state === "installing" && status.progress;
  const sourceSummary = (open ? error : sourceError) ? "서버 판 확인 불가"
    : !published || (open && !published.server && ["installed", "not_installed"].includes(published.state)) ? "서버 판 확인 중"
    : published.server ? [`서버 판 ${published.server.version}`,
      status?.local && !status.local.damaged && !["damaged", "installing", "rollback_available"].includes(status.state)
        ? status.local.version === published.server.version && status.local.manifest_sha256 === published.server.manifest_sha256
          ? "최신" : "새 판 있음" : ""].filter(Boolean).join(" · ")
      : published.state === "unpublished" ? "아직 팀에 공개된 판이 없습니다" : "서버 판 확인 불가";
  const localState = status && ["up_to_date", "update_available", "unavailable", "unpublished"].includes(status.state)
    ? status.local ? "installed" : "not_installed" : status?.state;
  const localSummary = error || (progress ? progress.stage === "copying" ? `복사 ${progress.percent}%` : "파일 확인 중"
    : status && localState ? [status.local ? `이 PC ${status.local.version}` : "", mvboardStateText[localState]].filter(Boolean).join(" · ") : "상태 확인 중");
  const summary = [localSummary, sourceSummary].join(" · ");
  useEffect(() => { onSummary?.(summary); }, [onSummary, summary]);
  const action = async (kind: "install" | "rollback" | "launch") => {
    if (!status || busy) return;
    setBusy(true); setMessage("");
    try {
      if (kind === "launch") await mvboardApi.launch();
      else await mvboardApi[kind](status);
      setMessage(kind === "launch" ? "MV Board를 열었습니다" : "설치를 바꿨습니다. 실행 중인 MV Board는 닫고 다시 열어 주세요");
    } catch { setMessage("작업을 마치지 못했습니다. 상태를 다시 확인해 주세요"); }
    finally { setBusy(false); window.dispatchEvent(new Event("mvboard-changed")); }
  };
  const disabled = busy || status?.state === "installing" || !!error;
  return <section className="settings-section">
    <h4>MV Board</h4>
    <p className="settings-desc">레퍼런스 보드 — 따로 여는 프로그램입니다. 보드 파일 하나에 자료가 모두 들어갑니다.</p>
    <div className="settings-install-row">
      <div className="settings-install-text">
        <span className="settings-install-name">MV Board</span>
        <span className="settings-install-sub" role="status">{busy && !progress ? "작업 중" : summary}</span>
      </div>
      {status?.server && <span className="settings-pill is-off">서버 판 {status.server.version}</span>}
      {status?.local && <span className="settings-pill is-on">이 PC {status.local.version}</span>}
    </div>
    <div className="settings-install-row">
      {status?.server && (status.state === "damaged" || status.local?.damaged || !status.local || status.server.version !== status.local.version) &&
        <button className="settings-action settings-action-sm" disabled={disabled} onClick={() => { void action("install"); }}>{status.state === "damaged" || status.local?.damaged ? "다시 설치" : status.local ? "업데이트" : "설치"}</button>}
      {status?.local && !status.local.damaged && <button className="settings-action settings-action-sm" disabled={disabled} onClick={() => { void action("launch"); }}>열기</button>}
      {status?.local?.previous_version && <button className="settings-action settings-action-sm" disabled={disabled} onClick={() => { void action("rollback"); }}>이전 판으로</button>}
    </div>
    <p className="settings-install-note">사용자 폴더에 설치합니다. 관리자 권한이 필요하지 않습니다.</p>
    {status?.local && status.running === null && <p className="settings-install-note">실행 여부 모름</p>}
    {message && <p className="settings-install-note" role="status">{message}</p>}
  </section>;
}
