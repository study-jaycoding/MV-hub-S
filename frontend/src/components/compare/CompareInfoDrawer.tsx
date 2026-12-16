// 버전 비교 창의 접는 '생성 정보' 서랍(Jay 12-11 B안) — 미디어 비교 틀(VideoCompareModal) 아래에 붙는다.
//  항목(모델·참고 그림·프롬프트·값)마다 버전 칸을 한 줄에 줄 맞춰 세운다. 칸 순서 = 틀의 보이는 순서(번호표 ⠿ 로 바꾼 순서).
import type { ReactNode } from "react";
import {
  commonPromptElements,
  commonPromptTokens,
  compareParamDiffers,
  compareParamKeys,
  compareParamValue,
  ELEMENT_RE,
  ELEMENT_SPLIT_RE,
  tokenizePrompt,
  extractPromptElements,
  promptTextTokens,
  refKey,
} from "../../lib/compareDiff";
import { useT } from "../../lib/i18n";
import { ChevronIcon } from "../common/ViewIcons";
import { CompareRefButtons, renderPrompt } from "./CompareGenerationColumn";
import type { CompareSourcePreview } from "./CompareSourceLightbox";
import type { Generation } from "../../types";
import "../../styles/compare-drawer.css";

/** 프롬프트 칸에 쓰는 글 — 화면 글(display_prompt)이 있으면 그것. */
export const comparePromptText = (g: Generation) => g.display_prompt || g.prompt || "";

const ICON = { width: 16, height: 16, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", strokeWidth: 2, strokeLinecap: "round" as const, "aria-hidden": true };
const DiffOnlyIcon = () => <svg {...ICON}><path d="M4 6h16M4 12h16M4 18h16" opacity=".35" /><path d="M4 12h9" /></svg>;
const TextOnlyIcon = () => <svg {...ICON}><path d="M4 6h16M4 10h16M4 14h10M4 18h7" /></svg>;

const distinct = (items: string[], common: Set<string>) => new Set(items.filter((x) => !common.has(x))).size;

export function CompareInfoDrawer({
  gens,
  order,
  modelName,
  open,
  onOpen,
  onlyDiff,
  onOnlyDiff,
  big,
  onBig,
  onSourcePreview,
}: {
  gens: Generation[];
  order: number[];
  modelName: (model: string | null, params?: Record<string, unknown> | null) => string;
  open: boolean;
  onOpen: (open: boolean) => void;
  onlyDiff: boolean;
  onOnlyDiff: (on: boolean) => void;
  big: boolean;
  onBig: (on: boolean) => void;
  onSourcePreview: (preview: CompareSourcePreview) => void;
}) {
  const t = useT();
  const prompts = gens.map(comparePromptText);
  const common = commonPromptTokens(prompts);
  const commonElems = commonPromptElements(prompts);
  const wordDiff = distinct(prompts.flatMap((p) => promptTextTokens(p).map((t) => t.toLowerCase())), common);
  const elemDiff = distinct(prompts.flatMap((p) => extractPromptElements(p).map((e) => e.toLowerCase())), commonElems);
  // 강조는 공통 집합으로, 줄을 숨길지는 순서·중복·엘리먼트 위치를 보존해 판정한다.
  const promptChanged = new Set(prompts.map(text => JSON.stringify(text.toLowerCase().split(ELEMENT_SPLIT_RE)
    .flatMap(part => ELEMENT_RE.test(part) ? [part] : tokenizePrompt(part))))).size > 1;
  const refsChanged = new Set(gens.map(g => JSON.stringify(g.references.map(ref => [
    refKey(ref), ref.type, ref.role, ref.asset_content_id, ref.target_project_id,
    ref.server_location?.server_origin, ref.server_location?.location_id,
  ])))).size > 1;
  // 공통 소스(모든 버전에 같이 들어간 참조) — 여기 없는 참조 = 다르게 들어간 소스(노란 테두리)
  const refSets = gens.map((g) => new Set(g.references.map(refKey)));
  const commonRefs = new Set([...(refSets[0] ?? [])].filter((k) => refSets.every((s) => s.has(k))));
  const refDiff = distinct(refSets.flatMap((s) => [...s]), commonRefs);
  const hasRefs = refSets.some((s) => s.size > 0);
  const allKeys = compareParamKeys(gens, false);
  const diffKeys = compareParamKeys(gens, true);
  const keys = onlyDiff ? diffKeys : allKeys;
  const models = gens.map((g) => modelName(g.model, g.params));
  const modelDiff = new Set(models).size > 1;
  const cols = order.map((i) => ({ i, g: gens[i] }));
  const shown = open || big; // 글만 크게면 서랍이 창을 채운다 — 접힘과 무관하게 편다

  const pills: [string, string][] = [];
  if (modelDiff) pills.push(["y", t("모델")]);
  if (elemDiff) pills.push(["g", t("엘리먼트 {count}").replace("{count}", String(elemDiff))]);
  if (wordDiff) pills.push(["y", t("단어 {count}").replace("{count}", String(wordDiff))]);
  if (promptChanged && !wordDiff && !elemDiff) pills.push(["y", t("프롬프트 순서·개수")]);
  if (diffKeys.length) pills.push(["y", t("값 {count}").replace("{count}", String(diffKeys.length))]);
  if (refDiff) pills.push(["y", t("참고 그림 {count}").replace("{count}", String(refDiff))]);
  else if (refsChanged) pills.push(["y", t("참고 그림 다름")]);

  // [다른 것만]이면 모든 버전이 같은 줄은 '같아서 숨긴 줄' 한 줄로 접는다
  const hidden: string[] = [];
  const row = (key: string, label: ReactNode, same: boolean, hiddenName: string, cell: (g: Generation, slot: number) => ReactNode) => {
    if (onlyDiff && same) {
      hidden.push(hiddenName);
      return null;
    }
    return (
      <div className="cmp-dr-row" key={key}>
        <div className="cmp-dr-lbl">{label}</div>
        <div className="cmp-dr-cells" style={{ gridTemplateColumns: `repeat(${cols.length}, minmax(220px, 1fr))` }}>
          {cols.map(({ i, g }, p) => (
            <div className="cmp-dr-cell" key={i}>
              {cell(g, p)}
            </div>
          ))}
        </div>
      </div>
    );
  };
  const rows = shown
    ? [
        row(
          "model",
          <>{big ? "번호 · 모델" : "모델"}{!modelDiff && <span className="cmp-dr-pill n">같음</span>}</>,
          !modelDiff,
          `모델 ${models[0] ?? ""}`,
          (g, p) => (
            <>
              {big && <span className="mcmp-num cmp-dr-num">{p + 1}</span>}
              <span>{modelName(g.model, g.params)}</span>
              {g.is_final && <span className="cmp-dr-final">★ 최종</span>}
            </>
          ),
        ),
        hasRefs &&
          row(
            "refs",
            <>참고 그림{refDiff > 0 && <span className="cmp-dr-pill y">{refDiff}장 다름</span>}</>,
            !refsChanged,
            "참고 그림",
            (g) =>
              g.references.length ? (
                <CompareRefButtons references={g.references} commonRefs={commonRefs} onSourcePreview={onSourcePreview} />
              ) : (
                <span className="cmp-dr-none">없음</span>
              ),
          ),
        row(
          "prompt",
          <>
            프롬프트
            {elemDiff > 0 && <span className="cmp-dr-pill g">엘리먼트 {elemDiff}</span>}
            {wordDiff > 0 && <span className="cmp-dr-pill y">단어 {wordDiff}</span>}
          </>,
          !promptChanged,
          "프롬프트",
          (g) => <div className="cmp-prompt">{renderPrompt(comparePromptText(g), common, commonElems)}</div>,
        ),
        allKeys.length > 0 &&
          row(
            "params",
            <>
              값
              {diffKeys.length > 0 && <span className="cmp-dr-pill y">{diffKeys.length}개 다름</span>}
              {onlyDiff && allKeys.length > diffKeys.length && (
                <span className="cmp-dr-pill n">같은 값 {allKeys.length - diffKeys.length}개 숨김</span>
              )}
            </>,
            diffKeys.length === 0,
            "값",
            (g) => (
              <div className="cmp-info">
                {keys.map((key) => (
                  <div key={key} className="cmp-info-row">
                    <span className="cmp-info-label">{key}</span>
                    <span className={"cmp-info-value" + (compareParamDiffers(gens, key) ? " cmp-diff" : "")}>
                      {compareParamValue(g, key)}
                    </span>
                  </div>
                ))}
              </div>
            ),
          ),
      ]
    : [];

  return (
    <div className={"cmp-dr" + (big ? " big" : "")}>
      <div className="cmp-dr-bar">
        <button
          type="button"
          className={"cmp-dr-title" + (shown ? " open" : "")}
          aria-expanded={shown}
          disabled={big}
          title={big ? "글만 크게를 끄면 접을 수 있습니다" : shown ? "생성 정보 접기" : "생성 정보 펴기"}
          onClick={() => onOpen(!open)}
        >
          <ChevronIcon dir="right" />
          생성 정보
        </button>
        <span className="cmp-dr-sum">
          {pills.length ? (
            pills.map(([tone, text]) => (
              <span key={text} className={"cmp-dr-pill " + tone}>
                {text}
              </span>
            ))
          ) : (
            <span className="cmp-dr-pill n">다른 곳 없음</span>
          )}
        </span>
        <span className="cmp-dr-btns">
          <button
            type="button"
            className={"cmp-dr-tg" + (onlyDiff ? " on" : "")}
            aria-pressed={onlyDiff}
            title="모든 버전이 같은 줄·값은 접고 다른 것만"
            onClick={() => onOnlyDiff(!onlyDiff)}
          >
            <DiffOnlyIcon />
            다른 것만
          </button>
          <button
            type="button"
            className={"cmp-dr-tg" + (big ? " on" : "")}
            aria-pressed={big}
            title={big ? "그림을 다시 보기" : "그림을 접고 글만 크게(옛 프롬프트 비교)"}
            onClick={() => onBig(!big)}
          >
            <TextOnlyIcon />
            글만 크게
          </button>
        </span>
      </div>
      {rows}
      {shown && hidden.length > 0 && <div className="cmp-dr-hidden">같아서 숨긴 줄 — {hidden.join(" · ")}</div>}
    </div>
  );
}
