import { useState } from "react";
import { headBackground, type HeadStyle } from "../../lib/sceneHead";
import type { SceneCard } from "../../lib/scenes";
import { BoldIcon, GroupDeleteIcon, ItalicIcon, LockIcon, StrikeIcon, TextAlignIcon, UnderlineIcon } from "../common/ViewIcons";
import { SceneObjectToolbar, type SceneObjectToolbarProps } from "./SceneObjectToolbar";
import { HEAD_BG_COLORS, HEAD_TEXT_COLORS } from "./sceneColors";

type Props = Omit<SceneObjectToolbarProps, "target" | "headerHeight" | "children"> & {
  card: SceneCard;
  onStyle: (style: HeadStyle) => void;
  onDelete: () => void;
};
const FAMILIES = { sans: "기본", serif: "명조", mono: "고정폭", hand: "손글씨" } as const;
// 정렬 펼침 = 아이콘 + 영어 이름(힉스필드 막대와 같은 4가지, Jay 12-01)
const ALIGNS = { left: "Left", center: "Center", right: "Right", justify: "Justify" } as const;
// 크기 펼침 = 힉스필드 막대와 같은 이름·값(Jay 12-01) — 새 Head 기본 32 는 펼침에 없고 입력 칸에 보인다
const SIZES = [["Small", 16], ["Medium", 24], ["Large", 40], ["Extra large", 64], ["Huge", 96]] as const;

export function SceneHeadToolbar({ card, onStyle, onDelete, ...anchor }: Props) {
  const [menu, setMenu] = useState<"bg" | "color" | "family" | "size" | "align" | null>(null);
  const toggle = (next: typeof menu) => setMenu(previous => previous === next ? null : next);
  const change = (style: HeadStyle) => { onStyle(style); setMenu(null); };
  const textColor = card.color || "#e8c341";
  return <SceneObjectToolbar {...anchor} target="head" headerHeight={0}>
    {card.locked ? <button className="on" title="제목 잠금 풀기" onClick={() => change({ locked: false })}><LockIcon locked /></button> : <>
      {/* 배경 색 → 글씨 색(힉스필드 막대 순서, Jay 12-01). 단추 동그라미 = 판에 보이는 색, 펼침 동그라미 = 고르는 색 */}
      <div className="scene-toolbar-control">
        <button title="배경 색" aria-label={card.bg ? `배경 색 ${card.bg}` : "배경 색 없음"} aria-expanded={menu === "bg"} onClick={() => toggle("bg")}>
          <span className={"scene-head-dot" + (headBackground(card.bg) ? "" : " none")} style={headBackground(card.bg) ? { background: headBackground(card.bg) } : undefined} />▾
        </button>
        {menu === "bg" && <div className="scene-head-palette">
          <div className="scene-head-palette-row">
            <button className="scene-head-dot none" title="배경 없음" aria-label="배경 없음" aria-pressed={!card.bg} onClick={() => change({ bg: undefined })} />
            {HEAD_BG_COLORS.map(bg => <button key={bg} className="scene-head-dot" style={{ background: bg }} title={bg} aria-label={`배경 ${bg}`} aria-pressed={card.bg === bg} onClick={() => change({ bg })} />)}
          </div>
        </div>}
      </div>
      <div className="scene-toolbar-control">
        <button title="글씨 색" aria-expanded={menu === "color"} onClick={() => toggle("color")}><span className="scene-head-dot" style={{ background: textColor }} />▾</button>
        {menu === "color" && <div className="scene-head-palette">
          {HEAD_TEXT_COLORS.map((row, index) => <div key={index} className="scene-head-palette-row">
            {row.map(color => <button key={color} className="scene-head-dot" style={{ background: color }} title={color} aria-label={`글씨 ${color}`} aria-pressed={textColor === color} onClick={() => change({ color })} />)}
            {index === HEAD_TEXT_COLORS.length - 1 && <label className="scene-head-dot custom" title="직접 고르기"><input type="color" aria-label="글씨 색 직접 고르기" value={textColor} onChange={event => onStyle({ color: event.target.value })} /></label>}
          </div>)}
        </div>}
      </div>
      <span className="scene-minimap-sep" />
      <div className="scene-toolbar-control">
        <button title="글꼴" aria-expanded={menu === "family"} onClick={() => toggle("family")}>Aa ▾</button>
        {menu === "family" && <div className="scene-head-menu">{(Object.keys(FAMILIES) as Array<keyof typeof FAMILIES>).map(fontFamily => <button key={fontFamily} aria-pressed={(card.fontFamily ?? "sans") === fontFamily} onClick={() => change({ fontFamily })}>{FAMILIES[fontFamily]}</button>)}</div>}
      </div>
      <div className="scene-toolbar-control">
        <button title="글씨 크기" aria-expanded={menu === "size"} onClick={() => toggle("size")}>{card.fontSize ?? 32}px ▾</button>
        {menu === "size" && <div className="scene-head-menu scene-head-size">
          {SIZES.map(([label, fontSize]) => <button key={fontSize} aria-pressed={(card.fontSize ?? 32) === fontSize} onClick={() => change({ fontSize })}>{label}<span>{fontSize}</span></button>)}
          <i className="scene-head-menu-sep" />
          <input key={card.fontSize ?? 32} aria-label="글씨 크기 직접 입력" type="number" min={12} max={200} defaultValue={card.fontSize ?? 32}
            onBlur={event => { if (event.target.value.trim() && Number.isFinite(event.target.valueAsNumber)) change({ fontSize: event.target.valueAsNumber }); }}
            onKeyDown={event => { event.stopPropagation(); if (event.key === "Escape") event.currentTarget.value = String(card.fontSize ?? 32); if (event.key === "Enter" || event.key === "Escape") { event.preventDefault(); event.currentTarget.blur(); } }} />
        </div>}
      </div>
      <div className="scene-toolbar-control">
        <button title="글씨 정렬" aria-label={`글씨 정렬 ${ALIGNS[card.align ?? "left"]}`} aria-expanded={menu === "align"} onClick={() => toggle("align")}><TextAlignIcon align={card.align ?? "left"} /> ▾</button>
        {menu === "align" && <div className="scene-head-menu">{(Object.keys(ALIGNS) as Array<keyof typeof ALIGNS>).map(align => <button key={align} aria-pressed={(card.align ?? "left") === align} onClick={() => change({ align })}><TextAlignIcon align={align} />{ALIGNS[align]}</button>)}</div>}
      </div>
      <span className="scene-minimap-sep" />
      <button title="굵게" aria-pressed={card.bold !== false} className={card.bold !== false ? "on" : ""} onClick={() => change({ bold: card.bold === false })}><BoldIcon /></button>
      <button title="기울임" aria-pressed={!!card.italic} className={card.italic ? "on" : ""} onClick={() => change({ italic: !card.italic })}><ItalicIcon /></button>
      <button title="밑줄" aria-pressed={!!card.underline} className={card.underline ? "on" : ""} onClick={() => change({ underline: !card.underline })}><UnderlineIcon /></button>
      <button title="취소선" aria-pressed={!!card.strike} className={card.strike ? "on" : ""} onClick={() => change({ strike: !card.strike })}><StrikeIcon /></button>
      <span className="scene-minimap-sep" />
      <button title="제목 잠그기" onClick={() => change({ locked: true })}><LockIcon locked={false} /></button>
      <button title="제목 삭제" className="danger" onClick={onDelete}><GroupDeleteIcon /></button>
    </>}
  </SceneObjectToolbar>;
}
