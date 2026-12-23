import { useEffect, useRef, useState } from "react";
import resolveIcon from "../../assets/davinci-resolve.png";
import { errorDetail } from "../../lib/http";
import { useT } from "../../lib/i18n";
import { useModalFocus } from "../../lib/keyGate";
import { manageApi, type EditPreview, type EditResult } from "../../lib/manageApi";
import { useEscapeClose } from "../../lib/useEscapeClose";

export function EditFinalDialog({ pid, folder, canSave, onClose, onSaved }: {
  pid: string;
  folder: string;
  canSave: boolean;
  onClose: () => void;
  onSaved: (results: EditResult[], session?: string, warning?: string) => void;
}) {
  const t = useT();
  const ref = useRef<HTMLDivElement>(null);
  const [timeline, setTimeline] = useState<string>();
  const [view, setView] = useState<EditPreview | null>(null);
  const [checked, setChecked] = useState(new Set<string>());
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  useModalFocus(ref, true);
  useEscapeClose(() => { if (!saving) onClose(); }, true);

  useEffect(() => {
    let active = true;
    manageApi.previewEditFinal(pid, folder, timeline).then(next => {
      if (!active) return;
      setView(next);
      setChecked(new Set([...next.items.filter(item => !item.compound), ...next.releases ?? []].map(item => item.key)));
    }).catch(reason => {
      if (active) setError(errorDetail(reason));
    });
    return () => { active = false; };
  }, [pid, folder, timeline]);

  const promote = view?.items.filter(item => checked.has(item.key)) ?? [];
  const covered = new Set([...view?.final_folders ?? [], ...promote.map(item => item.folder_path)]);
  const release = view?.releases?.filter(item => covered.has(item.folder_path) && checked.has(item.key)) ?? [];
  const empty = !promote.length && !release.length;
  const save = async () => {
    if (!canSave || !view || empty || saving) return;
    setSaving(true);
    try {
      const keys = promote.map(item => item.key);
      const response = await manageApi.saveEditFinal(pid, folder, view, keys, release.map(item => item.key));
      if (!ref.current) return;
      const names = new Map([...promote, ...release].map(item => [item.key, item.filename]));
      onSaved(response.results.filter(result => names.has(result.key))
        .map(result => ({ ...result, filename: names.get(result.key) })), response.edit_session, response.release_warning ?? view.release_warning);
    } catch (reason) {
      setView(null);
      setError(errorDetail(reason));
      setSaving(false);
    }
  };

  const choices = (compound: boolean, returning = false) => {
    const items = returning ? view?.releases ?? [] : view?.items.filter(item => item.compound === compound) ?? [];
    if ((compound || returning) && !items.length) return null;
    return <>
      <p className="export-pick-title">{returning ? t("공유로 돌아갈 것") : compound ? t("복합 클립에 든 것으로 보임") : t("최종으로 바꿀 것")}{" "}
        <b className={returning ? "add" : compound ? "estimate" : "direct"}>{items.length}</b>
        {compound && t(" — 맞으면 체크")}
      </p>
      {compound && <p>{t("어느 타임라인의 복합 클립인지 확인할 수 없습니다")}</p>}
      {items.length > 0 && <div className="export-pick">
        {items.map(item => <label key={item.key} title={item.folder_path}>
          <input type="checkbox" disabled={saving || (returning && !covered.has(item.folder_path))}
            checked={checked.has(item.key) && (!returning || covered.has(item.folder_path))} onChange={event => {
            const next = new Set(checked);
            if (event.target.checked) next.add(item.key);
            else next.delete(item.key);
            setChecked(next);
          }} />
          <span className="export-cut">{item.folder_path.split(/[\\/]/).pop()?.trim()}</span>{item.filename}
          <span className="export-transition">
            <span className={"export-badge kind-" + (returning ? "final" : "shared")}>{returning ? t("최종") : t("공유")}</span>
            → <span className={"export-badge kind-" + (returning ? "shared" : "final")}>{returning ? t("공유") : t("최종")}</span>
          </span>
        </label>)}
      </div>}
    </>;
  };

  return <div ref={ref} className="export-modal" role="dialog" aria-modal="true" aria-label={t("편집 → 최종")}>
    <div className="export-modal-box export-edit">
      <h3><img src={resolveIcon} alt="" />{folder && folder + " "}{t("편집 → 최종")}</h3>
      {error ? <p role="alert">{t(error)}</p> : !view ? <p>{t("다빈치 타임라인을 읽는 중")}</p> : <>
        <label htmlFor="export-timeline">{t("다빈치 타임라인")}</label>
        <select id="export-timeline" className="manage-proj-select" value={view.timeline_id} disabled={saving}
          onChange={event => {
            setView(null);
            setChecked(new Set());
            setTimeline(event.target.value);
          }}>
          {view.timelines.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
        </select>
        {view.nested > 0 && <p>{t("안에 넣은 타임라인 {count}개 — 그 타임라인을 골라 따로 저장하세요").replace("{count}", String(view.nested))}</p>}
        {choices(false)}
        {choices(true)}
        {choices(false, true)}
        {!!view.releases?.length && <p>{t("같은 컷에서 이제 타임라인에 없는 최종입니다. 체크를 풀면 최종으로 남습니다.")}</p>}
        {view.release_warning && <p role="status">{t(view.release_warning)}</p>}
        <div className="export-edit-counts">
          <div>{t("이미 최종")}<b>{view.already}</b></div>
          <div>{t("공유 전이거나 보류·미완료라서 제외")}<b>{view.excluded}</b></div>
          <div>{t("알아보지 못한 클립")}<b>{view.unknown}</b></div>
          <div>{t("다른 폴더에서 쓰인 것")}<b>{view.outside}</b></div>
          {view.other_project > 0 && <div>{t("다른 프로젝트")}<b>{view.other_project}</b></div>}
        </div>
        <p>{t("최종으로 표시하고 파일까지 렌더 폴더에 저장합니다.")}</p>
      </>}
      <div className="export-modal-btns">
        <button type="button" className="export-ghost-btn" onClick={onClose} disabled={saving}>{t("취소")}</button>
        <button type="button" className="export-btn export-btn-final export-edit-btn" disabled={!canSave || !view || empty || saving} onClick={save}>
          {t("최종으로 바꾸고 저장")}
        </button>
      </div>
    </div>
  </div>;
}
