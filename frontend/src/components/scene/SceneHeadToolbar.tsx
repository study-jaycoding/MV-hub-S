import { useT } from "../../lib/i18n";
import { type SceneTable, type TableStyle } from "../../lib/sceneTable";
import { useState } from "react";
import { headBackground, type HeadStyle } from "../../lib/sceneHead";
import type { SceneCard } from "../../lib/scenes";
import { normalizeMemoCard } from "../../lib/sceneMemo";
import { AuthorIcon, BoldIcon, GroupDeleteIcon, ItalicIcon, LockIcon, StrikeIcon, TextAlignIcon, UnderlineIcon } from "../common/ViewIcons";
import { SceneObjectToolbar, type SceneObjectToolbarProps } from "./SceneObjectToolbar";
import { HEAD_BG_COLORS, inkOn } from "./sceneColors";
import { SceneColorPalette } from "./SceneColorPalette";

type Props = Omit<SceneObjectToolbarProps, "target" | "headerHeight" | "children"> & {
  card: SceneCard;
  tableTarget?: { style: TableStyle; opts: NonNullable<SceneTable["opts"]>; deleteLabel: "Delete row" | "Delete column" | "Delete table"; deleteDisabled: boolean; onOption: (key: keyof NonNullable<SceneTable["opts"]>, value: boolean) => void };
  onStyle: (style: HeadStyle & Pick<SceneCard, "hideAuthor">) => void;
  onDelete: () => void;
};
const FAMILIES = { sans: "기본", serif: "명조", mono: "고정폭", hand: "손글씨" } as const;
// 정렬 펼침 = 아이콘 + 영어 이름(힉스필드 막대와 같은 4가지, Jay 12-01)
const ALIGNS = { left: "Left", center: "Center", right: "Right", justify: "Justify" } as const;
// 크기 펼침 = 힉스필드 막대와 같은 이름·값(Jay 12-01) — 새 Head 기본 32 는 펼침에 없고 입력 칸에 보인다
const SIZES = [["Small", 16], ["Medium", 24], ["Large", 40], ["Extra large", 64], ["Huge", 96]] as const;

export function SceneHeadToolbar({ card: rawCard, tableTarget, onStyle, onDelete, ...anchor }: Props) {
  const t = useT();
  const isMemo = rawCard.kind === "memo", card = isMemo ? normalizeMemoCard(rawCard) : rawCard;
  const isTable = rawCard.kind === "table", text = tableTarget?.style ?? card;
  const label = isTable ? "표" : isMemo ? "메모" : "제목", bold = isMemo || isTable ? !!text.bold : text.bold !== false;
  const [menu, setMenu] = useState<"bg" | "color" | "family" | "size" | "align" | "table" | null>(null);
  const toggle = (next: typeof menu) => setMenu(previous => previous === next ? null : next);
  const change = (style: HeadStyle & Pick<SceneCard, "hideAuthor">) => { onStyle(style); setMenu(null); };
  const textColor = text.color || (isTable ? "#e9ecf1" : isMemo ? inkOn(card.bg) : "#e8c341");
  const background = isMemo ? card.bg : headBackground(card.bg);
  return <SceneObjectToolbar {...anchor} target={isTable ? "table" : isMemo ? "memo" : "head"} headerHeight={0}>
    {card.locked ? <button className="on" title={t("{label} 잠금 풀기").replace("{label}", t(label))} onClick={() => change({ locked: false })}><LockIcon locked /></button> : <>
      {/* 배경 색 → 글씨 색(힉스필드 막대 순서, Jay 12-01). 단추 동그라미 = 판에 보이는 색, 펼침 동그라미 = 고르는 색 */}
      {!isTable && <div className="scene-toolbar-control">
        <button title={t("배경 색")} aria-label={card.bg ? t("배경 색 {color}").replace("{color}", card.bg) : t("배경 색 없음")} aria-expanded={menu === "bg"} onClick={() => toggle("bg")}>
          <span className={"scene-palette-dot" + (background ? "" : " none")} style={background ? { background } : undefined} />▾
        </button>
        {menu === "bg" && <div className="scene-palette">
          <div className="scene-palette-row">
            {!isMemo && <button className="scene-palette-dot none" title={t("배경 없음")} aria-label={t("배경 없음")} aria-pressed={!card.bg} onClick={() => change({ bg: undefined })} />}
            {HEAD_BG_COLORS.map(bg => <button key={bg} className="scene-palette-dot" style={{ background: bg }} title={bg} aria-label={t("배경 {color}").replace("{color}", bg)} aria-pressed={card.bg === bg} onClick={() => change({ bg })} />)}
          </div>
        </div>}
      </div>}
      <div className="scene-toolbar-control">
        <button title={t("글씨 색")} aria-expanded={menu === "color"} onClick={() => toggle("color")}><span className="scene-palette-dot" style={{ background: textColor }} />▾</button>
        {menu === "color" && <SceneColorPalette label="글씨" value={textColor} customValue={textColor} onPick={color => color && change({ color })} onCustom={color => onStyle({ color })} />}
      </div>
      <span className="scene-minimap-sep" />
      <div className="scene-toolbar-control">
        <button title={t("글꼴")} aria-expanded={menu === "family"} onClick={() => toggle("family")}>Aa ▾</button>
        {menu === "family" && <div className="scene-head-menu">{(Object.keys(FAMILIES) as Array<keyof typeof FAMILIES>).map(fontFamily => <button key={fontFamily} aria-pressed={(text.fontFamily ?? "sans") === fontFamily} onClick={() => change({ fontFamily })}>{t(FAMILIES[fontFamily])}</button>)}</div>}
      </div>
      <div className="scene-toolbar-control">
        <button title={t("글씨 크기")} aria-expanded={menu === "size"} onClick={() => toggle("size")}>{text.fontSize ?? (isTable ? 16 : 32)}px ▾</button>
        {menu === "size" && <div className="scene-head-menu scene-head-size">
          {SIZES.map(([label, fontSize]) => <button key={fontSize} aria-pressed={(text.fontSize ?? (isTable ? 16 : 32)) === fontSize} onClick={() => change({ fontSize })}>{label}<span>{fontSize}</span></button>)}
          <i className="scene-head-menu-sep" />
          <input key={text.fontSize ?? (isTable ? 16 : 32)} aria-label={t("글씨 크기 직접 입력")} type="number" min={12} max={200} defaultValue={text.fontSize ?? (isTable ? 16 : 32)}
            onBlur={event => { if (event.target.value.trim() && Number.isFinite(event.target.valueAsNumber)) change({ fontSize: event.target.valueAsNumber }); }}
            onKeyDown={event => { event.stopPropagation(); if (event.key === "Escape") event.currentTarget.value = String(text.fontSize ?? (isTable ? 16 : 32)); if (event.key === "Enter" || event.key === "Escape") { event.preventDefault(); event.currentTarget.blur(); } }} />
        </div>}
      </div>
      <div className="scene-toolbar-control">
        <button title={t("글씨 정렬")} aria-label={t("글씨 정렬 {align}").replace("{align}", ALIGNS[text.align ?? "left"])} aria-expanded={menu === "align"} onClick={() => toggle("align")}><TextAlignIcon align={text.align ?? "left"} /> ▾</button>
        {menu === "align" && <div className="scene-head-menu">{(Object.keys(ALIGNS) as Array<keyof typeof ALIGNS>).map(align => <button key={align} aria-pressed={(text.align ?? "left") === align} onClick={() => change({ align })}><TextAlignIcon align={align} />{ALIGNS[align]}</button>)}</div>}
      </div>
      <span className="scene-minimap-sep" />
      <button title={t("굵게")} aria-pressed={bold} className={bold ? "on" : ""} onClick={() => change({ bold: !bold })}><BoldIcon /></button>
      {isMemo ? <button title={t("쓴 사람")} aria-pressed={!card.hideAuthor} className={!card.hideAuthor ? "on" : ""} onClick={() => change({ hideAuthor: !card.hideAuthor })}><AuthorIcon /></button> : <><button title={t("기울임")} aria-pressed={!!text.italic} className={text.italic ? "on" : ""} onClick={() => change({ italic: !text.italic })}><ItalicIcon /></button>
      <button title={t("밑줄")} aria-pressed={!!text.underline} className={text.underline ? "on" : ""} onClick={() => change({ underline: !text.underline })}><UnderlineIcon /></button>
      <button title={t("취소선")} aria-pressed={!!text.strike} className={text.strike ? "on" : ""} onClick={() => change({ strike: !text.strike })}><StrikeIcon /></button></>}
      <span className="scene-minimap-sep" />
      <button title={t("{label} 잠그기").replace("{label}", t(label))} onClick={() => change({ locked: true })}><LockIcon locked={false} /></button>
      {isTable && tableTarget && <div className="scene-toolbar-control">
        <button title={t("표 설정")} aria-label={t("표 설정")} aria-expanded={menu === "table"} onClick={() => toggle("table")}>…</button>
        {menu === "table" && <div className="scene-head-menu scene-table-options">
          <span className="scene-table-options-title">Table options</span>
          {([["inside", "Inside borders"], ["outline", "Outline borders"], ["innerFill", "Inner grid"], ["outerFill", "Outer grid"]] as const).map(([key, label]) => <button key={key} className={tableTarget.opts[key] ? "on" : ""} aria-pressed={tableTarget.opts[key]} onClick={() => tableTarget.onOption(key, !tableTarget.opts[key])}>{label}</button>)}
          <i className="scene-head-menu-sep" />
          <button className="danger" disabled={tableTarget.deleteDisabled} onClick={() => { onDelete(); setMenu(null); }}>{tableTarget.deleteLabel}</button>
        </div>}
      </div>}
      {!isTable && <button title={t("{label} 삭제").replace("{label}", t(label))} className="danger" onClick={onDelete}><GroupDeleteIcon /></button>}
    </>}
  </SceneObjectToolbar>;
}
