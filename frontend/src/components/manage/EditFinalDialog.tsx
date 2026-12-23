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
  onSaved: (results: EditResult[], session?: string) => void;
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
      setChecked(new Set(next.items.filter(item => !item.compound).map(item => item.key)));
    }).catch(reason => {
      if (active) setError(errorDetail(reason));
    });
    return () => { active = false; };
  }, [pid, folder, timeline]);

  const save = async () => {
    if (!canSave || !view || !checked.size || saving) return;
    setSaving(true);
    try {
      const response = await manageApi.saveEditFinal(pid, folder, view, [...checked]);
      if (!ref.current) return;
      const names = new Map(view.items.map(item => [item.key, item.filename]));
      onSaved(response.results.filter(result => checked.has(result.key))
        .map(result => ({ ...result, filename: names.get(result.key) })), response.edit_session);
    } catch (reason) {
      setView(null);
      setError(errorDetail(reason));
      setSaving(false);
    }
  };

  const choices = (compound: boolean) => {
    const items = view?.items.filter(item => item.compound === compound) ?? [];
    if (compound && !items.length) return null;
    return <>
      <p>{compound ? t("복합 클립에 든 것으로 보임") : t("최종으로 바꿀 것")}{" "}
        <b className={compound ? "estimate" : "direct"}>{items.length}</b>
        {compound && t(" — 맞으면 체크")}
      </p>
      {compound && <p>{t("어느 타임라인의 복합 클립인지 확인할 수 없습니다")}</p>}
      {items.length > 0 && <div className="export-pick">
        {items.map(item => <label key={item.key} title={item.folder_path}>
          <input type="checkbox" disabled={saving} checked={checked.has(item.key)} onChange={event => {
            const next = new Set(checked);
            if (event.target.checked) next.add(item.key);
            else next.delete(item.key);
            setChecked(next);
          }} />
          <span>{item.folder_path.split(/[\\/]/).pop()?.trim()}</span>{item.filename}
        </label>)}
      </div>}
    </>;
  };

  return <div ref={ref} className="export-modal" role="dialog" aria-modal="true" aria-label={t("편집 저장")}>
    <div className="export-modal-box export-edit">
      <h3>{folder && folder + " "}{t("편집 저장")}</h3>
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
        <button type="button" className="export-ghost-btn export-edit-btn" disabled={!canSave || !view || !checked.size || saving} onClick={save}>
          <img src={resolveIcon} alt="" />{saving ? t("최종 지정 중") : t("편집 저장")} ({checked.size})
        </button>
      </div>
    </div>
  </div>;
}
