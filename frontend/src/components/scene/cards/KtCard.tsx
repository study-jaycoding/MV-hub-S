// KT 노드 카드 본문(B안, Jay 2026-12-23) — 평소엔 작은 카드, 고르면 아래로 단추 막대와 설정이 펼쳐진다. 셸은 부모 소유, Fragment 만 반환.
//  [KT 입력]은 이 PC 의 KT 창을 채운다(lib/ktApi). 생성은 사람이 KT 화면에서 누르거나, 허브가 큐 등록을 끄지 않았으면(기본 켜짐) [KT 생성]이 확인 창을 거쳐 한 번 등록한다.
import { useEffect, useRef, useState, useSyncExternalStore, type CSSProperties, type ReactNode, type SyntheticEvent } from "react";
import ktLogo from "../../../assets/kt-logo.svg";
import { getAccountNamespace } from "../../../lib/accountScope";
import type { Generation, PreviewTarget, WorkspaceContext } from "../../../types";
import { KtResultMark } from "../../KtResultMark";
import { useKtResult } from "../../../lib/ktResult";
import { isKtDraft } from "../../../lib/resultOrigin";
import { folderChipLabel } from "../../../lib/folderLabel";
import { flashMsg } from "../../../lib/flash";
import { HistoryBoardNode } from "../../history/HistoryBoardNode";
import { historyResultProps, type HistPass } from "./GenerationCard";
import { variantBadgeText, variantIds } from "../../../lib/scenes";
import { attachKtResults, ktAttempts, refreshKtAttempt, subscribeKtAttempts, fillKt, ktCatalogNow, watchKtCatalog, readKtMedia, submitKt, subscribeKtCatalog } from "../../../lib/ktApi";
import { t as translate, useT } from "../../../lib/i18n";
import { KT_FRAMES_FEATURE, KT_LIBRARY_FEATURE, KT_MEDIA_FEATURE, KT_SET_FEATURE, hubFeaturesKnown, hubHasFeature, KT_RESULT_FEATURE, KT_OPTIONS_FEATURE, KT_SUBMIT_FEATURE, subscribeHubFeatures } from "../../../lib/hubFeatures";
import {
  KT_BACKGROUNDS, KT_EXTRAS, KT_FORMATS, KT_IMAGE_ROLES,
  followKtRun, ktChosen, ktFingerprint, ktLibraryCount, ktLibraryVideo, ktRunOf, ktShotSteps, ktShotUrl, resolveKtInputs, failKtRun, runKtFill, runKtSubmit, subscribeKtRuns, type KtInputs,
} from "../../../lib/sceneKt";
import { refMediaSrc, refThumbSrc } from "../../../lib/sceneMedia";
import { type SceneCard, type SceneEdge, type SceneKtCfg, type ScenePortLane } from "../../../lib/scenes";
import { spotlightParamLabel, spotlightValueLabel } from "../../../lib/spotlightPromptConfig";
import { HostConfirm } from "../../common/HostConfirm";
import { ResultStackIcon } from "../../common/ViewIcons";
import { SceneNodeIcon } from "../SceneNodeIcon";

const PORTS: Array<[ScenePortLane, string]> = [["model", "Model 입력"], ["ref", "참고 이미지·영상 입력"], ["text", "Text 입력"], ["set", "SET 입력"]];
const durations = ([first, last]: readonly [number, number]) => Array.from({ length: last - first + 1 }, (_, i) => String(first + i));
const FILL_TIP = "이 PC의 KT 창에 값을 채움\n생성은 KT 화면에서 직접 누름";
const SUBMIT_TIP = "확인 창에서 한 번 더 누르면 KT 큐에 등록";
const FOLLOW_MS = 5000;
const ratioText = (ratio: string) => ratio === "adaptive" || ratio === "auto" ? "자동" : ratio;
const secondsText = (seconds: number) => Number.isNaN(seconds) ? "확인 필요" : seconds + "초";
const stop = (event: SyntheticEvent) => event.stopPropagation();

function Row({ name, children }: { name: string; children: ReactNode }) {
  return <span className="scene-kt-row"><span className="k">{name}</span><span className="v">{children}</span></span>;
}
function Dot({ lane }: { lane: ScenePortLane }) {
  return <i className={"scene-kt-dot " + lane} />;
}
function Pick({ name, value, options, onPick }: { name: string; value: string; options: ReadonlyArray<readonly [string, string]>; onPick: (value: string) => void }) {
  return (
    <select aria-label={name} value={value} onChange={event => onPick(event.target.value)}>
      {/* 목록에 없는 값(불러온 파일의 옛 값)을 첫 항목인 것처럼 보이지 않게 한다 */}
      {!options.some(([id]) => id === value) && <option value={value} disabled>고르기</option>}
      {options.map(([id, label]) => <option key={id} value={id}>{label}</option>)}
    </select>
  );
}
// 따로 저장된 작은 그림(thumb)은 쓰지 않는다 — 보이는 그림이 보낼 파일(file_path)과 같아야 한다
const thumbOf = ({ image }: KtInputs) => image ? refThumbSrc({ ...image, thumb: undefined }) : undefined;
const openShot = ({ target }: KtInputs) => target && <a className="scene-kt-open" href={target.id} target="_blank" rel="noreferrer" onMouseDown={stop} onClick={stop} onDoubleClick={stop}>{translate("KT 샷 열기")}</a>;
const plain = (values: readonly string[]) => values.map(value => [value, value] as const);

const THINKING = spotlightValueLabel("medium", "thinking_level");
const backgroundText = (value: string) => KT_BACKGROUNDS[value as keyof typeof KT_BACKGROUNDS] ?? value;
const extraText = (inputs: KtInputs) => ktChosen(inputs).map(([key, value]) => ` · ${KT_EXTRAS[key].label} ${KT_EXTRAS[key].values[value] ?? value}`).join("");
const optionsText = (inputs: KtInputs) => (inputs.kind === "image"
  ? `${ratioText(inputs.ratio)} · ${inputs.resolution} · ${inputs.format} · 배경 ${backgroundText(inputs.background)}${inputs.choices.thinking ? " · 생각 보통" : ""}`
  : `${ratioText(inputs.ratio)} · ${secondsText(inputs.duration)} · ${inputs.resolution}`) + extraText(inputs);
function MediaRows({ inputs, pictures }: { inputs: KtInputs; pictures?: string[] }) {
  const t = useT();
  return (["image", "video"] as const).map(kind => {
    const items = inputs.media.map((ref, i) => ({ ref, src: pictures?.[i] ?? refThumbSrc({ ...ref, thumb: undefined }) })).filter(item => item.ref.type === kind);
    if (!items.length) return null;
    const title = t(kind === "image" ? "이미지" : "영상");
    return <Row key={kind} name={title}><span className="scene-kt-media">{items.map(({ ref, src }, i) =>
      <span key={i}>{kind === "video" && (pictures || !src)
        ? <video src={src ?? refMediaSrc(ref)} muted playsInline preload="metadata" controls={!!pictures} />
        : <img src={src} alt="" draggable={false} />}{inputs.framed && !inputs.issues.length ? t(["시작", "끝"][i]) : `${title} ${i + 1}`}</span>)}</span></Row>;
  });
}
const roleText = ({ framed, media, imageRole }: KtInputs) => framed && media.length > 1 ? "첫 프레임 · 끝 프레임" : KT_IMAGE_ROLES[imageRole];

function SaveTo({ inputs, summary = false }: { inputs: KtInputs; summary?: boolean }) {
  const t = useT(), target = inputs.assignment;
  const label = [target?.projectId && inputs.projectName + "/" + target.folderPath,
    ...(target?.tags.map(tag => "#" + tag) ?? [])].filter(Boolean).join(" ");
  return <Row name={t("저장 위치")}>{inputs.setLinked && <Dot lane="set" />}
    {label ? <span className="prompt">{label}</span>
      : <span className="none">{t(summary || inputs.setLinked ? "미분류" : "SET을 이으면 들어옴")}</span>}</Row>;
}

// 생성 요청 확인 창에 보이는 값 = 보낼 값
function Summary({ inputs, pictures }: { inputs: KtInputs; pictures?: string[] }) {
  const t = useT(), count = ktLibraryCount(inputs), video = inputs.media.some(ref => ref.type === "video");
  return (
    <span className="scene-kt-summary">
      <Row name="대상 샷">{inputs.target?.label ?? "없음"}</Row>
      <Row name="모델">{inputs.model.label}</Row>
      <Row name="옵션">{optionsText(inputs)}</Row>
      {!!count && <span className="warn scene-kt-once">{t("누르면 이미지 {n}장이 KT 공용 보관함에 올라가 남음 · KT 사용자에게 보일 수 있음").replace("{n}", String(count))}</span>}
      {inputs.media.length ? <MediaRows inputs={inputs} pictures={pictures} /> : <Row name="이미지">없음</Row>}
      {inputs.kind === "video" && inputs.media.length > 0 && <Row name="이미지 역할">{roleText(inputs)}</Row>}
      {ktLibraryVideo(inputs) && <span className="warn">{t("영상은 KT 공용 보관함에 등록됨 · 같은 영상이 있으면 그것을 씀")}</span>}
      {video && inputs.model.id.startsWith("alibaba/") && <span className="warn">{t("넣은 영상 길이도 비용에 들어감")}</span>}
      <Row name="프롬프트"><span className="prompt">{inputs.prompt || "없음"}</span></Row>
      {inputs.ignored.length > 0 && <Row name="안 넘김">{inputs.ignored.map(spotlightParamLabel).join(", ")}</Row>}
      <SaveTo inputs={inputs} summary />
      <Row name="비용"><span className="warn">금액을 확인하지 못함</span></Row>
    </span>
  );
}

const BUSY_TIP = "KT에 입력하는 중\nKT 창을 건드리지 마세요";

// 캔버스를 바꾸면 새로 만든다 — 가져온 사본은 카드 id 가 같을 수 있어 열어 둔 창이 다른 캔버스에 남는다
export function KtCard(props: KtCardProps) {
  return <KtCardBody key={props.sceneId} {...props} />;
}

interface KtCardProps {
  hist?: HistPass;
  editable?: boolean;
  sel?: boolean;
  width?: number;
  height?: number;
  fill?: boolean;
  card: SceneCard;
  sceneId: string;
  workspace?: WorkspaceContext;
  generations?: Record<string, Generation>;
  missingIds?: ReadonlySet<string>;
  onResults?: (ids: string[], restored: boolean) => boolean | void;
  onPreview?: (target: PreviewTarget) => void;
  variantCount?: number; // 결과 수 배지에 띄울 수, 0 = 배지 없음(생성 카드와 같은 scenes.variantBadgeCount)
  onVariants?: () => void;
  onOutPortDown?: (event: React.MouseEvent, id: string) => void;
  cardsById: ReadonlyMap<string, SceneCard>;
  edges: readonly SceneEdge[];
  laneDelta: (lane: ScenePortLane, card: SceneCard) => number;
  open: boolean; // 이 카드 하나만 골랐고 편집할 수 있을 때
  onConfig: (cardId: string, patch: SceneKtCfg) => void;
}

function KtCardBody({ hist, editable, sel, width, height, fill, card, sceneId, cardsById, edges, laneDelta, open, onConfig, workspace, generations, missingIds, onResults, onPreview, variantCount = 0, onVariants, onOutPortDown }: KtCardProps) {
  const t = useT();
  const setEnabled = useSyncExternalStore(subscribeHubFeatures, () => hubHasFeature(KT_SET_FEATURE));
  const catalog = useSyncExternalStore(subscribeKtCatalog, ktCatalogNow);
  const hub = useSyncExternalStore(subscribeHubFeatures, () => hubHasFeature(KT_OPTIONS_FEATURE) ? "ok" : hubFeaturesKnown() ? "old" : "wait");
  const libraryEnabled = useSyncExternalStore(subscribeHubFeatures, () => hubHasFeature(KT_LIBRARY_FEATURE));
  const mediaEnabled = useSyncExternalStore(subscribeHubFeatures, () => hubHasFeature(KT_MEDIA_FEATURE));
  const framesEnabled = useSyncExternalStore(subscribeHubFeatures, () => hubHasFeature(KT_FRAMES_FEATURE));
  const inputs = resolveKtInputs(card, cardsById, edges, catalog, generations, missingIds);
  const enabled = useSyncExternalStore(subscribeHubFeatures, () => hubHasFeature(KT_RESULT_FEATURE));
  const attempts = useSyncExternalStore(subscribeKtAttempts, () => ktAttempts(sceneId, card.id));
  const ids = variantIds(card);
  // 사람이 직접 담은 뒤에는 옛 담기 안내를 보이지 않는다
  const assigning = generations?.[card.genId || ids[0]]?.project_id ? undefined : attempts?.map(item => item.assignments?.[card.genId || ids[0]]).find(Boolean);
  const notice = assigning === "pending" ? "담기 대기 · 다시 시도 예정" : assigning && ({
    file: "담기 실패 · 파일 형식이나 크기 확인",
    denied: "담기 실패 · 프로젝트 권한 없음", missing: "담기 실패 · 프로젝트나 결과 없음", workspace: "담기 실패 · 다른 워크스페이스",
  }[assigning] ?? "담기 실패 · 저장 위치 확인");
  const generation = enabled ? generations?.[card.genId || ids[0]] : undefined;
  const asset = generation?.deleted ? undefined : generation?.assets?.[0];
  const result = useKtResult(asset?.file_path);
  // ↻ 는 카드를 고르지 않고도 누른다 — 올려 둔 동안만 목록을 읽는다(KT 에 늘 묻지 않게)
  const [near, setNear] = useState(false);
  const needsCatalog = open || (near && !!asset && editable !== false);
  useEffect(() => { if (needsCatalog && hub === "ok") return watchKtCatalog(); }, [needsCatalog, hub]);
  const shot = generation?.params?.shot_name;
  // 확인 창을 연 때의 값(지문)·계정과 그때 읽은 그림 — 그사이 파일이 바뀌어도 본 그림이 나간다
  const [asking, setAsking] = useState<{ confirmation: string; account: string; blobs?: Blob[]; pictures?: string[] } | null>(null);
  useEffect(() => () => { asking?.pictures?.forEach(url => URL.revokeObjectURL(url)); }, [asking]);
  const fingerprint = ktFingerprint(inputs);
  const run = useSyncExternalStore(subscribeKtRuns, () => ktRunOf(sceneId, card.id, fingerprint));
  const setIssue = inputs.setIssue ?? (inputs.setLinked && !workspace ? "저장할 워크스페이스를 확인하세요." : undefined);
  const folderError = "라이브러리 폴더는 한 곳만 지정할 수 있습니다";
  const setMessage = setIssue && (setIssue.startsWith(folderError)
    ? t(folderError) + setIssue.slice(folderError.length) : t(setIssue));
  const issues = setMessage ? [...inputs.issues, setMessage] : inputs.issues;
  const describe = (issue: string) => {
    const asset = /^(이미지|영상) (\d+) · (.+)$/.exec(issue);
    if (asset) {
      const [, kind, number, reason] = asset;
      const unread = "KT 보관함 원본을 읽지 못함";
      const message = reason.startsWith(unread + " · ") ? t(unread) + reason.slice(unread.length) : t(reason);
      return t(kind) + " " + number + " · " + message;
    }
    const match = /^(?:이미지는 최대 |영상은 최대 |참고 파일은 최대 )(\d+)|^(@\w+\d+|<<<\w+\d+>>>)/.exec(issue);
    const value = match?.[1] || match?.[2];
    return value ? t(issue.replace(value, "{n}")).replace("{n}", value) : t(issue);
  };
  const count = libraryEnabled ? ktLibraryCount(inputs) : 0;
  const video = ktLibraryVideo(inputs);
  const leftover = (count || video) && (run?.state === "unknown" || run?.state === "failed" || run?.note) && t(video ? "KT 보관함에 남은 파일이 있을 수 있음" : "KT 보관함에 남은 그림이 있을 수 있음");
  const blocked = inputs.issues.length > 0;
  // 폴더 변경으로 KT의 중복 과금 방지 지문은 바꾸지 않는다.
  const confirmation = JSON.stringify([fingerprint, inputs.setLinked, inputs.assignment, setIssue, workspace, setEnabled, mediaEnabled, framesEnabled, count, (count || video) && run?.attempt, blocked, inputs.media.map(ref => ref.file_path)]);
  const targetId = ktShotUrl(card.ktCfg?.targetId) ?? "";
  const current = attempts?.find(item => item.id && item.id === run?.attempt);
  const restored = !run && attempts?.some(item => item.state === "accepted" && !item.unasked);
  const terminal = run?.state === "queued" && current && current.state !== "accepted" ? current : undefined;
  const state = terminal?.state ?? (restored ? "queued" : run?.state ?? (blocked ? "none" : "ready"));
  const notices = [leftover, run?.existing && t("앞 요청을 이어 봄 · 저장 위치는 그때 것"), notice && t(notice), asset && state !== "queued" && inputs.issues.map(describe).join(" · "), asset && state !== "queued" && setMessage].filter(Boolean).join("\n");
  // 갓 만든 카드(이은 것도 고른 샷도 없음)는 New·Comfy 처럼 흐린 마크만 보인다
  const fresh = !targetId && !edges.some(edge => edge.to === card.id);
  // 샷까지 고르기 전의 프로젝트·시퀀스 — 저장하는 것은 샷 하나다
  const [halfway, setHalfway] = useState("");
  const image = inputs.kind === "image";
  const canSubmit = useSyncExternalStore(subscribeHubFeatures, () => hubHasFeature(KT_OPTIONS_FEATURE) && hubHasFeature(KT_SUBMIT_FEATURE));
  const busyReason = state === "unknown" ? t("확인 필요") : state === "filling" ? t("접수 중") : state === "waiting" ? t("차례 기다리는 중") : "";
  const reason = blocked ? describe(inputs.issues[0]) : setMessage || busyReason || (!canSubmit ? t("생성은 KT 화면에서 직접 누름") : "");
  const draftTarget = generation && asset && isKtDraft(generation) && typeof shot === "string" && shot &&
    shot === inputs.target?.names[2] ? inputs.target : null;
  const thumb = thumbOf(inputs);
  const { choices, given } = inputs;
  // Model 과 같은 값을 고르면 카드에 남기지 않는다 — 점이 돌아오고 Model 을 따라간다
  const option = (name: string, label: string, value: string, options: ReadonlyArray<readonly [string, string]>, save: (value: string | undefined) => void) =>
    <Row key={name} name={label}>{given[name] === value && <Dot lane="model" />}<Pick name={label} value={value} options={options} onPick={picked => save(picked === given[name] ? undefined : picked)} /></Row>;
  const saveExtra = (key: string, value: string | undefined) => {
    const extras = { ...card.ktCfg?.extras };
    if (value === undefined) delete extras[key]; else extras[key] = value;
    onConfig(card.id, { extras });
  };
  const following = run?.state === "queued" && !!run.attempt && !terminal;
  useEffect(() => {
    if (!enabled || !onResults) return;
    const done = [...(attempts ?? [])];
    if (run?.genIds) done.push({ state: "done", id: run.attempt, gen_ids: run.genIds });
    attachKtResults(sceneId, card.id, done, ids, onResults);
  }, [enabled, attempts, run, sceneId, card, onResults]);
  const pending = attempts?.filter(item => item.state === "accepted" && item.id !== run?.attempt) ?? [];
  useEffect(() => {
    if (!following && !pending.length) return;
    const read = (id: string) => refreshKtAttempt(sceneId, card.id, id);
    const timer = setInterval(() => {
      if (document.hidden) return;
      if (following) void followKtRun(sceneId, card.id, fingerprint, read);
      for (const item of pending) if (item.id) void read(item.id);
    }, FOLLOW_MS);
    return () => clearInterval(timer);
  }, [following, sceneId, card.id, fingerprint, attempts, run?.attempt]);
  // 창이 떠 있는 동안 값이 바뀌면 닫는다 — 본 값과 다른 값이 나가지 않게
  if (asking !== null && (asking.confirmation !== confirmation || !!reason || editable === false)) setAsking(null);
  // 그림을 읽는 동안 값이 바뀌거나 카드가 사라지면 늦게 온 그림은 버린다
  const reading = useRef<object | null>(null);
  useEffect(() => () => { reading.current = null; }, [confirmation]);
  const ask = async () => {
    if (reason || editable === false) return;
    const account = getAccountNamespace();
    if (!inputs.media.length) return setAsking({ confirmation, account });
    if (reading.current) return;
    const mine = reading.current = {};
    const late = () => reading.current !== mine;
    try {
      const blobs: Blob[] = [];
      for (const ref of inputs.media) {
        blobs.push(await readKtMedia(ref));
        if (late() || getAccountNamespace() !== account) return;
      }
      setAsking({ confirmation, account, blobs, pictures: blobs.map(blob => URL.createObjectURL(blob)) });
    } catch (error) {
      if (!late()) failKtRun(sceneId, card.id, inputs, error);
    } finally {
      if (reading.current === mine) reading.current = null;
    }
  };

  return (
    <>
      <div className="scene-card-hd scene-card-hd-float scene-node-icon-label" role="img" aria-label="KT"><SceneNodeIcon kind="kt" size={16} /></div>
      <div className="scene-card-inner scene-kt-face" onMouseEnter={() => setNear(true)} onMouseLeave={() => setNear(false)}
        style={notices ? { "--kt-notice-h": `${notices.split("\n").length * 16 + 10}px` } as CSSProperties : undefined}>
        {state === "queued" ? (
          <div className="scene-kt-state running">
            <img src={ktLogo} alt="KT" className="scene-genloading-logo scene-kt-logo" draggable={false} />
            <b>{t("생성 중")}</b>{run?.note && <span>{describe(run.note)}</span>}{openShot(inputs)}
          </div>
        ) : generation && asset && result.path ? <>
          <HistoryBoardNode
            generation={result.path === asset.file_path ? generation : { ...generation, assets: [{ ...asset, file_path: result.path }] }}
            x={0}
            y={0}
            width={width ?? card.w ?? 200}
            height={height ?? card.h ?? 154}
            isRoot={false}
            isSelected={!!sel}
            onLine={false}
            offLine={false}
            fill={!!fill}
            {...historyResultProps(generation, hist)}
            onPreview={target => onPreview?.(target)}
            onInfo={target => hist?.onInfo?.(target.kind === "generation" ? { ...target, sceneId, cardId: card.id } : target)}
            folderChip={missingIds?.has(generation.id) ? undefined : folderChipLabel(generation.folder_path)}
            {...(editable === false ? { mode: "read" as const } : {
              onTag: hist?.onTag ? () => hist.onTag?.(generation, card.id) : undefined,
              onItemMenu: missingIds?.has(generation.id) || !hist?.onItemMenu ? undefined :
                (g: Generation, x: number, y: number, button: number) => hist.onItemMenu?.(g, x, y, button, card.id),
              onRegenerate: () => {
                const wait = reason || (catalog === undefined ? t("KT 목록을 읽는 중") : "");
                return wait ? flashMsg(wait) : void ask();
              },
            })}
          />
          <KtResultMark path={asset.file_path} statusOnly />
        </> : <>
          {state === "ready" && !setIssue && <>
            {thumb ? <img className="scene-kt-pic" src={thumb} alt="" draggable={false} /> : <div className="scene-kt-words">{inputs.prompt}</div>}
            <div className="scene-kt-foot">{inputs.target?.label}<small>{inputs.model.label}</small></div>
          </>}
          {fresh && <img src={ktLogo} alt="" className="scene-genempty-logo scene-kt-logo" draggable={false} />}
        </>}
        {!asset && ((state === "none" && !fresh) || (setIssue && ["ready", "done"].includes(state))) &&
          <div className="scene-kt-state scene-kt-issues"><b>{t("준비 안 됨")}</b><ul>{issues.map(issue => <li key={issue}>{describe(issue)}</li>)}</ul></div>}
        {state === "filled" && <div className="scene-kt-state"><span className="mark">✓</span><b>KT에 입력 끝</b><span>생성은 KT 화면에서 누름</span></div>}
        {state === "unknown" && <div className="scene-kt-state unknown"><span className="mark">?</span><b>확인 필요</b><span>접수됐는지 모름</span>{openShot(inputs)}</div>}
        {state === "done" && !asset && <div className="scene-kt-state"><span className="mark">✓</span><b>KT에서 완료</b><span>{run?.note ?? "결과는 KT 샷에서 확인"}</span>{openShot(inputs)}</div>}
        {(state === "failed" || (state === "done" && asset && run?.note)) && <div className="scene-kt-state failed"><span className="mark">!</span><b>실패</b><span>{describe(terminal?.note ?? run?.note ?? "생성 요청 안 됨")}</span></div>}
        {state === "waiting" && <div className="scene-kt-state"><b>{t("차례 기다리는 중")}</b><span>{t("앞 요청이 접수되면 보냄")}</span></div>}
        {/* 모습은 마크만(시안), 글은 설명 창과 아래 설정 칸에 */}
        {state === "filling" && <div className="scene-kt-state" title={BUSY_TIP}><img src={ktLogo} alt={BUSY_TIP.replace("\n", " · ")} className="scene-genloading-logo scene-kt-logo" draggable={false} /></div>}
        {notices && <div className="scene-kt-notice" role="status" title={notices}>{notices}</div>}
      </div>
      {enabled && variantCount > 0 && <button type="button" className="scene-multi-badge" title={`결과 ${variantCount}개 모두 보기`} aria-label={`결과 ${variantCount}개 모두 보기`}
        onMouseDown={stop} onClick={event => { stop(event); onVariants?.(); }}><ResultStackIcon />{variantBadgeText(variantCount)}</button>}
      {enabled && !!ids.length && <span className="scene-port out" title="결과 연결" onMouseDown={e => onOutPortDown?.(e, card.id)} />}
      {PORTS.map(([lane, title]) => (
        <span key={lane} className={"scene-port in lane-" + lane} data-role={lane} title={t(title)} style={{ top: `calc(50% + ${laneDelta(lane, card)}px)` }} />
      ))}
      {open && editable !== false && (
        <div className="scene-kt-below" onMouseDown={stop} onClick={stop} onDoubleClick={stop}>
          <div className="scene-cardgen-bar">
            <button type="button" className="scene-kt-btn" disabled={blocked || state === "unknown" || state === "queued" || state === "filling" || state === "waiting"}
              title={FILL_TIP} onClick={() => void runKtFill(sceneId, card.id, inputs, fillKt)}>KT 입력</button>
            <button type="button" className="scene-cardgen-go" disabled={!!reason}
              title={reason || SUBMIT_TIP} onClick={() => void ask()}>KT 생성</button>
          </div>
          {draftTarget &&
            <a className="scene-kt-open" href={draftTarget.id} target="_blank" rel="noreferrer">{t("KT에서 1080p 만들기")} ↗</a>}
          <div className="scene-kt-pop">
            {!!count && <span className="scene-kt-once">{t("누르면 이미지 {n}장이 KT 공용 보관함에 올라가 남음 · KT 사용자에게 보일 수 있음").replace("{n}", String(count))}</span>}
            {video && <span className="scene-kt-once">{t("영상은 KT 공용 보관함에 등록됨 · 같은 영상이 있으면 그것을 씀")}</span>}
            {catalog ? ktShotSteps(catalog, targetId || halfway).map(({ name, value, options }, i) =>
              <Row key={name} name={name}><Pick name={name} value={value} options={options} onPick={key => { if (i < 2) setHalfway(key); onConfig(card.id, { targetId: i < 2 ? "" : key }); }} /></Row>)
              : inputs.target && <Row name="대상 샷">{inputs.target.label}</Row>}
            {!catalog?.shots.length && <Row name="샷 목록"><span className="none">{catalog ? "KT에 샷이 없음" : hub === "old" ? "MV Hub를 다시 켜야 KT 목록이 나옴" : catalog === null ? "KT 목록을 못 읽음" : "KT 목록을 읽는 중"}</span></Row>}
            <Row name="모델">{inputs.model.label ? <><Dot lane="model" />{inputs.model.label}</> : <span className="none">Model을 이으면 들어옴</span>}</Row>
            {inputs.media.length ? <MediaRows inputs={inputs} /> : <Row name="이미지"><span className="none">Reference를 이으면 들어옴</span></Row>}
            {!!inputs.media.length && !image && !!inputs.model.id && <Row name="이미지 역할"><Dot lane={inputs.framed ? "text" : "ref"} />
              {inputs.framed ? roleText(inputs) : <Pick name="이미지 역할" value={card.ktCfg?.imageRole ?? inputs.imageRole} options={choices.roles.map(role => [role, KT_IMAGE_ROLES[role]] as const)}
                onPick={role => onConfig(card.id, { imageRole: role as keyof typeof KT_IMAGE_ROLES })} />}</Row>}
            <Row name="프롬프트">{inputs.prompt ? <><Dot lane="text" /><span className="prompt">{inputs.prompt}</span></> : <span className="none">Text를 이으면 들어옴</span>}</Row>
            <SaveTo inputs={inputs} />
            {inputs.model.id && <>
              {option("ratio", "비율", inputs.ratio, choices.ratios.map(ratio => [ratio, ratioText(ratio)] as const), ratio => onConfig(card.id, image ? { imageRatio: ratio } : { ratio }))}
              {!image && option("duration", "길이", String(inputs.duration), durations(choices.seconds).map(value => [value, value + "초"] as const), value => onConfig(card.id, { duration: value === undefined ? undefined : Number(value) }))}
              {option("resolution", "해상도", inputs.resolution, plain(choices.resolutions), resolution => onConfig(card.id, image ? { imageSize: resolution } : { resolution }))}
              {image && option("format", "출력 형식", inputs.format, Object.entries(KT_FORMATS), format => onConfig(card.id, { format }))}
              {image && option("background", "배경", inputs.background, Object.entries(KT_BACKGROUNDS), background => onConfig(card.id, { background }))}
              {choices.thinking && <Row name="생각 수준">{THINKING}</Row>}
              {(Object.keys(inputs.extras) as (keyof typeof KT_EXTRAS)[]).map(key => key === "seed"
                ? <Row key={key} name="Seed"><input type="number" aria-label="Seed" min={-1} step={1} placeholder="비우면 랜덤" value={inputs.extras.seed} onChange={event => saveExtra(key, event.target.value || undefined)} /></Row>
                : option(key, KT_EXTRAS[key].label, inputs.extras[key]!, Object.entries(KT_EXTRAS[key].values).filter(([value]) => value !== "draft" || inputs.resolution === "480p"), value => saveExtra(key, value)))}
            </>}
            {inputs.ignored.length > 0 && <Row name="안 넘김">{inputs.ignored.map(spotlightParamLabel).join(", ")}</Row>}
            <span className="scene-kt-once" role="status">{state === "filling" ? "KT에 입력하는 중 · KT 창을 건드리지 마세요" : "입력하는 동안 KT 창을 건드리지 마세요"}</span>
          </div>
        </div>
      )}
      {asking?.confirmation === confirmation && !reason && editable !== false && (
        <HostConfirm label="KT 생성 요청" title="KT에 생성을 요청할까요?" confirmLabel="생성 요청" danger={false} accent
          onConfirm={() => { setAsking(null); const { account, blobs } = asking; void runKtSubmit(sceneId, card.id, inputs, (sent, again, until) => account === getAccountNamespace() ? submitKt(sent, blobs, again, workspace ? { workspace, card_id: card.id, scene_id: sceneId } : undefined, until) : Promise.reject(new Error("계정이 바뀌어 멈춤"))); }} onCancel={() => setAsking(null)}>
          <Summary inputs={inputs} pictures={asking.pictures} />
          <span className="scene-kt-once">{run?.attempt ? "이미 등록한 값입니다. KT 큐에 한 번 더 등록합니다." : "KT 큐에 한 번만 등록합니다."} 비용이 들 수 있습니다.</span>
        </HostConfirm>
      )}
    </>
  );
}
