import { useT } from "../../lib/i18n";
// 캔버스 색 펼침 — Head 글씨 색·그룹 색이 같이 쓴다(Jay 12-01 "캔버스에서 색 고르는 곳은 다 이 모양").
//  진한 줄 11 + 옅은 줄 10 + 직접 고르기(무지개) · noneLabel 을 주면 끝에 '없음'(빈 고리에 빨간 사선).
import { CANVAS_COLORS } from "./sceneColors";

type Props = {
  label: string; // 단추 설명 앞말 — "글씨" · "그룹"
  value?: string; // 지금 색(없으면 '없음'이 눌린 표시)
  customValue: string; // 직접 고르기 칸의 처음 값
  onPick: (color: string | undefined) => void; // 동그라미·없음 — 고르고 닫는다
  onCustom: (color: string) => void; // 직접 고르기 — 끌어 바꾸는 동안 계속 온다(닫지 않음)
  onCustomEnd?: () => void;
  colors?: readonly (readonly string[])[];
  noneLabel?: string;
};

export function SceneColorPalette({ label, value, customValue, onPick, onCustom, onCustomEnd, colors = CANVAS_COLORS, noneLabel }: Props) {
  const t = useT();
  return <div className="scene-palette">
    {colors.map((row, index) => <div key={index} className="scene-palette-row">
      {row.map(color => <button key={color} className="scene-palette-dot" style={{ background: color }} title={color} aria-label={`${t(label)} ${color}`} aria-pressed={value === color} onClick={() => onPick(color)} />)}
      {index === colors.length - 1 && <>
        <label className="scene-palette-dot custom" title={t("직접 고르기")}><input type="color" aria-label={t("{label} 색 직접 고르기").replace("{label}", t(label))} value={customValue} onChange={event => onCustom(event.target.value)} onBlur={onCustomEnd}
          ref={el => { if (el) el.onchange = () => onCustomEnd?.(); }} /></label>{/* 고르기 창 닫힘(브라우저 change)도 끝 — React onChange 는 input 마다 와서 닫힘을 모른다. 초점이 남은 채 다시 연 고르기는 새 칸(묶음 리뷰 8 DR1) */}
        {noneLabel && <button className="scene-palette-dot none" title={t(noneLabel)} aria-label={t(noneLabel)} aria-pressed={!value} onClick={() => onPick(undefined)} />}
      </>}
    </div>)}
  </div>;
}
