import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { useT } from "../../lib/i18n";
import { useOutsideMouseDown } from "../../lib/useOutsideMouseDown";
import { TOOL_ICONS } from "./drawing/DrawDock";
import type { RegionAction, RegionItem } from "./drawing/strokes";
import { CloseIcon } from "../common/ViewIcons";
import { REGION_INTRO } from "./editPromptNotes";

export type Operation = RegionAction & { id: number; n: number };

export function regionOperations(regions: RegionItem[]): Operation[] {
  return regions.flatMap(({ n, ops }) => ops.map((op) => ({ ...op, n }))).sort((a, b) => a.id - b.id);
}

export function regionPrompt(ops: Operation[], prompt: string, extract?: RegionItem) {
  if (extract) return `${REGION_INTRO}\n${extract.n}번 상자 안의 대상만 원래 모습 그대로 남기고 나머지는 모두 투명하게`;
  if (!ops.length) return prompt.trim();
  const lines = ops.map((op) => {
    const name = `${op.n}번 상자`;
    switch (op.kind) {
      case "edit": return `${name}: ${op.text}`;
      case "color": return `${name}: 색을 ${op.color} 로 바꿔`;
      case "delete": return `${name} 안의 대상을 지우고 주변과 자연스럽게 채워`;
      case "bg_remove": return `${name} 안의 대상만 남기고 배경을 투명하게`;
    }
  });
  return [REGION_INTRO, ...lines, prompt.trim()].filter(Boolean).join("\n");
}

export const opText = (op: RegionAction & { n: number }) => `영역 ${op.n}` + (op.kind === "edit" ? `: ${op.text}`
  : op.kind === "color" ? `: 색 ${op.color}` : op.kind === "delete" ? " 삭제" : " 배경 삭제");

export function RegionChips({ ops, remove, edit }: { ops: Operation[]; remove: (op: Operation) => void; edit: (op: Operation) => void }) {
  const t = useT();
  return <div className="pe-region-chips">{ops.map((op) => {
    const red = op.kind === "delete" || op.kind === "bg_remove";
    const text = opText(op);
    return <span className={"pe-region-chip" + (red ? " red" : "")} key={op.id} title={t("눌러서 고치기")}
      onClick={() => edit(op)}>
      <button type="button" className="pe-region-edit">
        {op.kind === "color" && <i style={{ background: op.color }} />}
        {op.kind === "delete" && TOOL_ICONS.clear}
        <span>{text}</span>
      </button>
      <button type="button" aria-label={`${text} 작업 지우기`} onClick={(e) => {
        e.stopPropagation();
        remove(op);
      }}><CloseIcon /></button>
    </span>;
  })}</div>;
}

// 실제 표시 크기로 빈 쪽을 찾는다. 세로 그림·창 크기 변경·색 판이 열릴 때도 무대 안에 둔다.
export function BesideRegion({ region, src, children, panel, onOutside }: {
  region: RegionItem; src: { w: number; h: number }; children: ReactNode; panel?: boolean; onOutside?: () => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useOutsideMouseDown(ref, () => onOutside?.(), !!onOutside);
  useLayoutEffect(() => {
    const el = ref.current!, stage = el.parentElement!;
    const place = () => {
      const w = stage.clientWidth, h = stage.clientHeight, pw = el.offsetWidth, ph = el.offsetHeight;
      const l = region.x * w / src.w, r = (region.x + region.w) * w / src.w;
      const t = region.y * h / src.h, b = (region.y + region.h) * h / src.h;
      const gaps = [w - r - pw, l - pw, h - b - ph, t - ph];
      const side = gaps.indexOf(Math.max(...gaps));
      const x = side === 0 ? r + 12 : side === 1 ? l - pw - 12 : (l + r - pw) / 2;
      const y = side === 2 ? b + 12 : side === 3 ? t - ph - 12 : (t + b - ph) / 2;
      el.style.left = Math.max(4, Math.min(w - pw - 4, x)) + "px";
      el.style.top = Math.max(4, Math.min(h - ph - 4, y)) + "px";
    };
    place();
    const observer = new ResizeObserver(place);
    observer.observe(stage);
    observer.observe(el);
    return () => observer.disconnect();
  }, [region, src]);
  return <div ref={ref} className={"pe-region-float" + (panel ? " panel" : "")}>{children}</div>;
}

const clamp = (v: number) => Math.max(0, Math.min(1, v));
function toHex(h: number, s: number, v: number) {
  return "#" + [5, 3, 1].map((i) => {
    const k = (i + h / 60) % 6;
    return Math.round(255 * v * (1 - s * clamp(Math.min(k, 4 - k)))).toString(16).padStart(2, "0");
  }).join("").toUpperCase();
}

function fromHex(hex: string, previousHue = 160) {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255);
  const v = Math.max(r, g, b), delta = v - Math.min(r, g, b);
  const h = delta ? (360 + 60 * (v === r ? (g - b) / delta : v === g ? 2 + (b - r) / delta : 4 + (r - g) / delta)) % 360
    : previousHue;
  return { h, s: v ? delta / v : 0, v };
}

function ColorPicker({ initial, confirmLabel, done }: {
  initial?: string; confirmLabel: string; done: (color: string) => void;
}) {
  const [{ h, s, v }, setHsv] = useState(() => initial ? fromHex(initial) : { h: 160, s: 0.6, v: 0.7 });
  const [hex, setHex] = useState(initial ?? toHex(h, s, v));
  const valid = /^#[0-9a-f]{6}$/i;
  const choose = (value: string) => {
    setHex(value);
    if (valid.test(value)) setHsv(fromHex(value, h));
  };
  const pick = (sat: number, value: number) => {
    setHsv({ h, s: sat, v: value });
    setHex(toHex(h, sat, value));
  };
  const point = (e: React.PointerEvent) => {
    const rect = e.currentTarget.getBoundingClientRect();
    pick(clamp((e.clientX - rect.left) / rect.width), clamp(1 - (e.clientY - rect.top) / rect.height));
  };
  const Dropper = (window as Window & { EyeDropper?: new () => { open(): Promise<{ sRGBHex: string }> } }).EyeDropper;
  return <>
    <div className="pe-region-sv" style={{ backgroundColor: `hsl(${h} 100% 50%)` }} aria-label="채도와 밝기" role="group" tabIndex={0}
      onPointerDown={(e) => { e.currentTarget.setPointerCapture(e.pointerId); point(e); }}
      onPointerMove={(e) => { if (e.currentTarget.hasPointerCapture(e.pointerId)) point(e); }}
      onKeyDown={(e) => {
        if (!e.key.startsWith("Arrow")) return;
        e.preventDefault();
        pick(clamp(s + (e.key === "ArrowRight" ? 0.01 : e.key === "ArrowLeft" ? -0.01 : 0)),
          clamp(v + (e.key === "ArrowUp" ? 0.01 : e.key === "ArrowDown" ? -0.01 : 0)));
      }}><i style={{ left: s * 100 + "%", top: (1 - v) * 100 + "%" }} /></div>
    <input type="range" aria-label="색상" max={360} value={h} onChange={(e) => {
      const hue = Number(e.target.value);
      setHsv({ h: hue, s, v });
      setHex(toHex(hue, s, v));
    }} />
    <div className="pe-region-row">
      {Dropper && <button type="button" onClick={() => void new Dropper().open().then((r) => choose(r.sRGBHex)).catch(() => {})}>스포이드</button>}
      <i style={{ background: toHex(h, s, v) }} />
      <input aria-label="색상 코드" maxLength={7} value={hex} onChange={(e) => choose(e.target.value)} />
      <button type="button" disabled={!valid.test(hex)} onClick={() => done(hex.toUpperCase())}>{confirmLabel}</button>
    </div>
  </>;
}

export function RegionEditor({ add, background, canExtract, extract, close, initial }: {
  add: (op: RegionAction) => void; background: boolean; canExtract: boolean; extract: () => void; close: () => void;
  initial?: RegionAction; // 이름표에서 다시 연 작업
}) {
  const t = useT();
  const [mode, setMode] = useState<"edit" | "color" | "background" | "delete">(
    initial?.kind === "delete" ? "delete" :
    initial?.kind === "color" ? "color" : initial?.kind === "bg_remove" && background ? "background" : "edit");
  const [text, setText] = useState(initial?.kind === "edit" ? initial.text : "");
  const commit = () => { if (text.trim()) add({ kind: "edit", text: text.trim() }); };
  return <>
    <div className="pe-region-tools">
      <button type="button" aria-label="편집" title="편집" aria-pressed={mode === "edit"} onClick={() => setMode("edit")}>{TOOL_ICONS.pen}</button>
      <button type="button" aria-label="배경 삭제·추출" title={background ? "배경 삭제·추출" : "Nano Banana 3 에서만"}
        disabled={!background} aria-pressed={mode === "background"} onClick={() => setMode("background")}>
        <svg viewBox="0 0 24 24"><rect x="3" y="3" width="18" height="18" rx="3" strokeDasharray="3 2" /><circle cx="12" cy="12" r="5" /></svg>
      </button>
      <button type="button" aria-label="색" title="색" aria-pressed={mode === "color"} onClick={() => setMode("color")}>
        <svg viewBox="0 0 24 24"><path d="M12 3a9 9 0 1 0 0 18c4 0-1-6 4-6 8 0 6-12-4-12Z" /><path strokeWidth="3" strokeLinecap="round" d="M7 12h0m3-4h0m5 0h0" /></svg>
      </button>
      <button type="button" aria-label="삭제" title="삭제" aria-pressed={mode === "delete"} onClick={() => add({ kind: "delete" })}>{TOOL_ICONS.clear}</button>
    </div>
    <div className="pe-region-form">
      {mode === "delete" ? <button type="button" onClick={close}>{t("닫기")}</button>
      : mode === "background" && background ? <>
        <button type="button" onClick={() => add({ kind: "bg_remove" })}>{initial ? t("바꾸기") : "배경 삭제"}</button>
        <button type="button" disabled={!canExtract} onClick={extract}>추출 <small>바로 · 투명 PNG</small></button>
        <button type="button" onClick={close}>완료</button>
      </> : mode === "color" ? <ColorPicker initial={initial?.kind === "color" ? initial.color : undefined}
        confirmLabel={initial ? t("바꾸기") : t("완료")} done={(color) => add({ kind: "color", color })} /> :
        <div className="pe-region-row">
          <input aria-label="영역 지시" placeholder="어떻게 고칠까요?" value={text} onChange={(e) => setText(e.target.value)} autoFocus={!!initial}
            onKeyDown={(e) => { if (e.key === "Enter" && !e.nativeEvent.isComposing) { e.preventDefault(); commit(); } }} />
          <button type="button" aria-label={initial ? t("바꾸기") : "작업 추가"} disabled={!text.trim()} onClick={commit}>
            {initial ? t("바꾸기") : "→"}
          </button>
        </div>}
      {!background && <small>배경 삭제·추출은 Nano Banana 3 에서만</small>}
    </div>
  </>;
}
