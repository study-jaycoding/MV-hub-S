import { useState } from "react";
import type { SceneCard } from "../../lib/scenes";
import { STROKE_COLORS } from "../../lib/sceneStroke";
import { GroupDeleteIcon, LockIcon, StrokeWidthIcon } from "../common/ViewIcons";
import { SceneColorPalette } from "./SceneColorPalette";

type Props = {
  card: SceneCard;
  onStyle: (style: { color?: string; width?: 2 | 6; locked?: boolean }) => void;
  onDelete: () => void;
  onCustomStart: () => void;
  onCustomEnd: () => void;
};

export function SceneStrokeToolbar({ card, onStyle, onDelete, onCustomStart, onCustomEnd }: Props) {
  const [colorOpen, setColorOpen] = useState(false);
  const color = card.color ?? "#ffffff", width = card.stroke?.width ?? 2;
  const change = (style: Parameters<Props["onStyle"]>[0]) => { onCustomEnd(); onStyle(style); setColorOpen(false); };
  return card.locked ? <button className="on" title="선 잠금 풀기" onClick={() => change({ locked: false })}><LockIcon locked /></button> : <>
    <div className="scene-toolbar-control">
      <button title="선 색" aria-label={`선 색 ${color}`} aria-expanded={colorOpen} onClick={() => { onCustomEnd(); setColorOpen(previous => !previous); }}><span className="scene-palette-dot" style={{ background: color }} />▾</button>
      {colorOpen && <SceneColorPalette label="선" value={color} customValue={color} colors={[STROKE_COLORS]} onPick={next => next && change({ color: next })} onCustom={next => { onCustomStart(); onStyle({ color: next }); }} onCustomEnd={onCustomEnd} />}
    </div>
    {([2, 6] as const).map(next => <button key={next} title={next === 2 ? "얇게" : "굵게"} aria-label={next === 2 ? "얇게" : "굵게"} aria-pressed={width === next} className={width === next ? "on" : ""} onClick={() => change({ width: next })}><StrokeWidthIcon width={next} /></button>)}
    <span className="scene-minimap-sep" />
    <button title="선 잠그기" onClick={() => change({ locked: true })}><LockIcon locked={false} /></button>
    <button title="선 삭제" className="danger" onClick={() => { onCustomEnd(); onDelete(); }}><GroupDeleteIcon /></button>
  </>;
}
