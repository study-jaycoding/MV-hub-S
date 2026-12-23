// KT 노드 카드 본문(B안, Jay 2026-12-23) — 평소엔 작은 카드, 고르면 아래로 단추 막대와 설정이 펼쳐진다. 셸은 부모 소유, Fragment 만 반환.
//  대상이 KT 샷 주소면 [KT 입력]이 이 PC 의 KT 창을 실제로 채운다(lib/ktApi). 생성은 사람이 KT 화면에서 누른다.
//  허브가 큐 등록을 켰으면(기본 꺼짐) 이미지 모델은 [KT 생성 요청]이 확인 창을 거쳐 한 번 등록한다. 모의 샷은 화면 속 상태만 바꾼다.
import { useEffect, useRef, useState, useSyncExternalStore, type ReactNode, type SyntheticEvent } from "react";
import { createPortal } from "react-dom";
import ktLogo from "../../../assets/kt-logo.svg";
import { useModalFocus } from "../../../lib/keyGate";
import { checkKt, fillKt, ktCatalogNow, loadKtCatalog, readKtImage, submitKt, subscribeKtCatalog } from "../../../lib/ktApi";
import { hubHasFeature, KT_SUBMIT_FEATURE } from "../../../lib/hubFeatures";
import {
  KT_BACKGROUNDS, KT_DURATION, KT_FORMATS, KT_IMAGE_RATIOS, KT_IMAGE_ROLES, KT_IMAGE_SIZES, KT_MOCK_TARGETS, KT_RATIOS, KT_RESOLUTIONS,
  followKtRun, ktFingerprint, ktResultsOf, ktRunOf, ktShotUrl, resolveKtInputs, runKtFill, runKtMock, runKtSubmit, showKtResult, subscribeKtRuns, type KtInputs, type KtMockResult,
} from "../../../lib/sceneKt";
import { refThumbSrc } from "../../../lib/sceneMedia";
import { variantBadgeText, type SceneCard, type SceneEdge, type SceneKtCfg, type ScenePortLane } from "../../../lib/scenes";
import { spotlightParamLabel, spotlightValueLabel } from "../../../lib/spotlightPromptConfig";
import { useEscapeClose } from "../../../lib/useEscapeClose";
import { HostConfirm } from "../../common/HostConfirm";
import { ResultStackIcon } from "../../common/ViewIcons";
import { SceneNodeIcon } from "../SceneNodeIcon";

const PORTS: Array<[ScenePortLane, string]> = [["model", "Model 입력"], ["ref", "Reference 입력\n이미지 한 장"], ["text", "Text 입력"]];
const DURATIONS = Array.from({ length: KT_DURATION.max - KT_DURATION.min + 1 }, (_, i) => String(KT_DURATION.min + i));
const MOCK_TIP = "모의\n화면 속 상태만 바꿈";
const FILL_TIP = "이 PC의 KT 창에 값을 채움\n생성은 KT 화면에서 직접 누름";
const URL_PICK = "url";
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
const openShot = ({ target }: KtInputs) => target?.real
  ? <a className="scene-kt-open" href={target.id} target="_blank" rel="noreferrer" onMouseDown={stop} onClick={stop} onDoubleClick={stop}>KT 샷 열기</a>
  : <button type="button" className="scene-kt-open" disabled title="모의 카드라 열 KT 샷이 없음">KT 샷 열기</button>;
const plain = (values: readonly string[]) => values.map(value => [value, value] as const);

const THINKING = spotlightValueLabel("medium", "thinking_level");
const backgroundText = (value: string) => KT_BACKGROUNDS[value as keyof typeof KT_BACKGROUNDS] ?? value;
const optionsText = (inputs: KtInputs) => inputs.kind === "image"
  ? `${ratioText(inputs.ratio)} · ${inputs.resolution} · ${inputs.format} · 배경 ${backgroundText(inputs.background)} · 생각 보통`
  : `${ratioText(inputs.ratio)} · ${secondsText(inputs.duration)} · ${inputs.resolution}`;
const imageText = (inputs: KtInputs) => inputs.kind === "image" ? "이미지 1" : KT_IMAGE_ROLES[inputs.imageRole];

// 모의 결과 그림 — 넣은 그림(없으면 글)을 번호마다 색만 돌려 보인다. 만든 영상이 아니다.
function ResultPicture({ result }: { result: KtMockResult }) {
  const thumb = thumbOf(result.inputs);
  return thumb ? <img className="scene-kt-pic" src={thumb} alt="" draggable={false} style={{ filter: `hue-rotate(${(result.no - 1) * 70}deg)` }} />
    : <div className="scene-kt-words">{result.inputs.prompt}</div>;
}

// 결과 모아 보기 — 생성 카드의 '생성 결과' 창과 같은 모양. 그 창은 실제 생성물용이라(지우기·공유가 서버로 간다) 모의 결과에 쓰지 않는다.
function ResultsWindow({ results, shown, onShow, onClose }: { results: readonly KtMockResult[]; shown: number; onShow: (no: number) => void; onClose: () => void }) {
  useEscapeClose(onClose);
  const boxRef = useRef<HTMLElement>(null);
  useModalFocus(boxRef);
  return createPortal(
    <div className="scene-varpop-backdrop scene-kt-results" onClick={stop} onDoubleClick={stop}
      onMouseDown={event => { event.stopPropagation(); if (event.target === event.currentTarget) onClose(); }}>
      <section ref={boxRef} className="scene-varwin" role="dialog" aria-modal="true" aria-label="KT 모의 결과" tabIndex={-1}>
        <header className="folder-peek-hd">
          <span className="folder-peek-title">KT 모의 결과 {results.length}개</span>
          <button type="button" className="folder-peek-x" onClick={onClose} title="닫기 (Esc)" aria-label="닫기">✕</button>
        </header>
        <div className="scene-kt-grid">
          {[...results].reverse().map(result => (
            <div key={result.no} className="scene-kt-result">
              {result.no === shown ? <span className="scene-varpop-cur">썸네일</span>
                : <button type="button" className="scene-varpop-rep" title="이 결과를 카드 썸네일로 지정" onClick={() => onShow(result.no)}>썸네일</button>}
              <div className="scene-kt-tile"><ResultPicture result={result} /><div className="scene-kt-foot">모의 결과 {result.no}<small>{optionsText(result.inputs)}</small></div></div>
            </div>
          ))}
        </div>
      </section>
    </div>, document.body);
}

// 생성 요청 확인 창에 보이는 값 = 보낼 값
function Summary({ inputs, picture }: { inputs: KtInputs; picture?: string }) {
  const thumb = picture ?? thumbOf(inputs);
  return (
    <span className="scene-kt-summary">
      <Row name="대상 샷">{inputs.target?.label ?? "없음"}</Row>
      <Row name="모델">{inputs.model.label}</Row>
      <Row name="옵션">{optionsText(inputs)}</Row>
      <Row name="이미지">{inputs.image ? <>{thumb && <img src={thumb} alt="" />}{imageText(inputs)}</> : "없음"}</Row>
      <Row name="프롬프트"><span className="prompt">{inputs.prompt || "없음"}</span></Row>
      {inputs.ignored.length > 0 && <Row name="안 넘김">{inputs.ignored.map(spotlightParamLabel).join(", ")}</Row>}
      <Row name="비용"><span className="warn">금액을 확인하지 못함</span></Row>
    </span>
  );
}

// 결과가 있으면 카드는 늘 고른 결과를 보이고, 지금 값의 상태는 아래 한 줄로 적는다
const STATE_LINE = { filling: "KT에 입력하는 중", filled: "KT에 입력 끝", queued: "KT 큐에 등록됨", done: "KT에서 완료", unknown: "확인 필요 · 접수됐는지 모름", failed: "실패 · 생성 요청 안 됨" };

const BUSY_TIP = { filling: "KT에 입력하는 중\nKT 창을 건드리지 마세요", queued: "KT 큐에 등록됨\n모의 결과 기다리는 중" };

// 캔버스를 바꾸면 새로 만든다 — 가져온 사본은 카드 id 가 같을 수 있어 열어 둔 창이 다른 캔버스에 남는다
export function KtCard(props: KtCardProps) {
  return <KtCardBody key={props.sceneId} {...props} />;
}

interface KtCardProps {
  card: SceneCard;
  sceneId: string;
  cardsById: ReadonlyMap<string, SceneCard>;
  edges: readonly SceneEdge[];
  laneDelta: (lane: ScenePortLane, card: SceneCard) => number;
  open: boolean; // 이 카드 하나만 골랐고 편집할 수 있을 때
  onConfig: (cardId: string, patch: SceneKtCfg) => void;
}

function KtCardBody({ card, sceneId, cardsById, edges, laneDelta, open, onConfig }: KtCardProps) {
  const catalog = useSyncExternalStore(subscribeKtCatalog, ktCatalogNow);
  const mocked = KT_MOCK_TARGETS.some(item => item.id === card.ktCfg?.targetId);
  useEffect(() => { if (open && !mocked) void loadKtCatalog(); }, [open, mocked]); // 모의 샷은 KT 에 접속하지 않는다
  const inputs = resolveKtInputs(card, cardsById, edges, catalog);
  // 확인 창을 연 때의 값(지문)과, 진짜 요청이면 그때 읽은 그림 — 그사이 파일이 바뀌어도 본 그림이 나간다
  const [asking, setAsking] = useState<{ fingerprint: string; blob?: Blob; picture?: string } | null>(null);
  useEffect(() => () => { if (asking?.picture) URL.revokeObjectURL(asking.picture); }, [asking]);
  const fingerprint = ktFingerprint(inputs);
  const run = useSyncExternalStore(subscribeKtRuns, () => ktRunOf(sceneId, card.id, fingerprint));
  const mock = useSyncExternalStore(subscribeKtRuns, () => ktResultsOf(sceneId, card.id));
  const real = !!inputs.target?.real;
  const results = real ? [] : mock.items.filter(item => item.done); // 진짜 샷의 카드에 모의 결과를 보이지 않는다
  const shown = results.find(item => item.no === mock.shown);
  const [browsing, setBrowsing] = useState(false);
  const blocked = inputs.issues.length > 0;
  const targetId = card.ktCfg?.targetId ?? "";
  const state = blocked ? "none" : run?.state ?? "ready";
  // 갓 만든 카드(이은 것도 고른 샷도 없음)는 New·Comfy 처럼 흐린 마크만 보인다
  const fresh = !shown && !targetId && !edges.some(edge => edge.to === card.id);
  // 주소 칸에 적는 중인 글 — 저장된 값과 어긋나면(되돌리기 등) 버리고 저장된 값을 보인다
  const [draft, setDraft] = useState<string | null>(null);
  const typed = draft !== null && (ktShotUrl(draft) ?? "") === targetId ? draft : null;
  const shots = catalog?.shots ?? [];
  const typing = typed !== null || (real && !shots.some(shot => shot.url === targetId)); // 목록에 있는 샷은 이름으로 보인다
  const image = inputs.kind === "image";
  const listed = real ? catalog?.models.find(item => item.id === inputs.model.id) : undefined;
  const canSubmit = !real || (image && hubHasFeature(KT_SUBMIT_FEATURE));
  const thumb = thumbOf(inputs);
  const { locked } = inputs;
  const following = real && run?.state === "queued" && !!run.attempt;
  useEffect(() => {
    if (!following) return;
    const timer = setInterval(() => { if (!document.hidden) void followKtRun(sceneId, card.id, fingerprint, checkKt); }, FOLLOW_MS);
    return () => clearInterval(timer);
  }, [following, sceneId, card.id, fingerprint]);
  // 창이 떠 있는 동안 값이 바뀌면 닫는다 — 본 값과 다른 값이 나가지 않게
  if (asking !== null && asking.fingerprint !== fingerprint) setAsking(null);
  // 그림을 읽는 동안 값이 바뀌거나 카드가 사라지면 늦게 온 그림은 버린다
  const live = useRef("");
  useEffect(() => { live.current = fingerprint; return () => { live.current = ""; }; }, [fingerprint]);
  const reading = useRef<{ fingerprint: string } | null>(null);
  const ask = async () => {
    if (!real) return setAsking({ fingerprint });
    if (reading.current?.fingerprint === fingerprint) return;
    const mine = reading.current = { fingerprint };
    const late = () => reading.current !== mine || live.current !== fingerprint;
    try {
      const blob = await readKtImage(inputs);
      if (late()) return;
      setAsking({ fingerprint, blob, picture: URL.createObjectURL(blob) });
    } catch (error) {
      if (!late()) void runKtSubmit(sceneId, card.id, inputs, () => Promise.reject(error)); // 까닭을 카드에 적는다
    } finally {
      if (reading.current === mine) reading.current = null;
    }
  };

  return (
    <>
      <div className="scene-card-hd scene-card-hd-float scene-node-icon-label" role="img" aria-label="KT"><SceneNodeIcon kind="kt" size={16} /></div>
      <div className="scene-card-inner scene-kt-face">
        {shown ? <>
          <ResultPicture result={shown} />
          <div className="scene-kt-foot">모의 결과 {shown.no}
            <small className={state}>{state === "ready" ? shown.inputs.model.label : state === "none" ? inputs.issues.join(" · ") : STATE_LINE[state]}</small></div>
        </> : <>
        {state === "ready" && <>
          {thumb ? <img className="scene-kt-pic" src={thumb} alt="" draggable={false} /> : <div className="scene-kt-words">{inputs.prompt}</div>}
          <div className="scene-kt-foot">{inputs.target?.label}<small>{inputs.model.label}</small></div>
        </>}
        {fresh && <img src={ktLogo} alt="" className="scene-genempty-logo scene-kt-logo" draggable={false} />}
        {state === "none" && !fresh && <div className="scene-kt-state"><b>준비 안 됨</b><ul>{inputs.issues.map(issue => <li key={issue}>{issue}</li>)}</ul></div>}
        {state === "filled" && <div className="scene-kt-state"><span className="mark">✓</span><b>KT에 입력 끝</b><span>{real ? "생성은 KT 화면에서 누름" : "아직 생성 요청 안 함"}</span></div>}
        {state === "unknown" && <div className="scene-kt-state unknown"><span className="mark">?</span><b>확인 필요</b><span>접수됐는지 모름</span>{openShot(inputs)}</div>}
        {real && state === "queued" && <div className="scene-kt-state"><span className="mark">✓</span><b>KT 큐에 등록됨</b><span>{run?.note ?? "KT에서 만드는 중"}</span>{openShot(inputs)}</div>}
        {state === "done" && <div className="scene-kt-state"><span className="mark">✓</span><b>KT에서 완료</b><span>{run?.note ?? "결과는 KT 샷에서 확인"}</span>{openShot(inputs)}</div>}
        {state === "failed" && <div className="scene-kt-state failed"><span className="mark">!</span><b>실패</b><span>{run?.note ?? "생성 요청 안 됨"}</span></div>}
        </>}
        {/* 모습은 마크만(시안), 글은 설명 창과 아래 설정 칸에 — 앞 결과가 있으면 그 위에 겹친다 */}
        {(state === "filling" || (state === "queued" && !real)) && <div className={"scene-kt-state" + (shown ? " over" : "")} title={BUSY_TIP[state]}>
          <img src={ktLogo} alt={BUSY_TIP[state].replace("\n", " · ")} className="scene-genloading-logo scene-kt-logo" draggable={false} /></div>}
        {!real && !fresh && <span className="scene-kt-mock" title={"모의 카드\nKT에 접속하거나 파일을 보내지 않음"}>모의</span>}
      </div>
      {results.length > 1 && (
        <button type="button" className="scene-multi-badge" title={`결과 ${results.length}개 모두 보기`} aria-label={`결과 ${results.length}개 모두 보기`}
          onMouseDown={stop} onDoubleClick={stop} onClick={event => { event.stopPropagation(); setBrowsing(true); }}>
          <ResultStackIcon />{variantBadgeText(results.length)}
        </button>
      )}
      {browsing && <ResultsWindow results={results} shown={mock.shown} onShow={no => showKtResult(sceneId, card.id, no)} onClose={() => setBrowsing(false)} />}
      {PORTS.map(([lane, title]) => (
        <span key={lane} className={"scene-port in lane-" + lane} data-role={lane} title={title} style={{ top: `calc(50% + ${laneDelta(lane, card)}px)` }} />
      ))}
      {open && (
        <div className="scene-kt-below" onMouseDown={stop} onClick={stop} onDoubleClick={stop}>
          <div className="scene-cardgen-bar">
            <button type="button" className="scene-kt-btn" disabled={blocked || state === "unknown" || state === "queued" || state === "filling"}
              title={real ? FILL_TIP : MOCK_TIP} onClick={() => { if (real) void runKtFill(sceneId, card.id, inputs, fillKt); else runKtMock(sceneId, card.id, "fill", inputs); }}>KT 입력</button>
            <button type="button" className="scene-cardgen-go" disabled={blocked || !canSubmit || state === "unknown" || (real && state === "filling")}
              title={!canSubmit ? "생성은 KT 화면에서 직접 누름" : real ? SUBMIT_TIP : MOCK_TIP} onClick={() => void ask()}>KT 생성 요청</button>
          </div>
          <div className="scene-kt-pop">
            <Row name="대상 샷"><Pick name="대상 샷" value={typing ? URL_PICK : targetId} options={[...shots.map(shot => [shot.url, shot.label] as const), [URL_PICK, "KT 샷 주소 넣기"], ...KT_MOCK_TARGETS.map(item => [item.id, item.label] as const)]}
              onPick={id => { setDraft(id === URL_PICK ? "" : null); onConfig(card.id, { targetId: id === URL_PICK ? "" : id }); }} /></Row>
            {catalog === null && <Row name="샷 목록"><span className="none">KT 목록을 못 읽음</span></Row>}
            {typing && <Row name="샷 주소"><input aria-label="KT 샷 주소" className={typed && !real ? "bad" : undefined} spellCheck={false} placeholder="KT 샷 화면의 주소" value={typed ?? targetId}
              onChange={event => { setDraft(event.target.value); onConfig(card.id, { targetId: ktShotUrl(event.target.value) ?? "" }); }} /></Row>}
            <Row name="모델">{locked.model && <Dot lane="model" />}{inputs.model.label}</Row>
            <Row name="이미지">{inputs.image ? <><Dot lane="ref" />{thumb && <img src={thumb} alt="" />}
              {image ? imageText(inputs) : <Pick name="이미지 역할" value={card.ktCfg?.imageRole ?? inputs.imageRole} options={Object.entries(KT_IMAGE_ROLES)}
                onPick={role => onConfig(card.id, { imageRole: role as keyof typeof KT_IMAGE_ROLES })} />}</> : <span className="none">Reference를 이으면 들어옴</span>}</Row>
            <Row name="프롬프트">{inputs.prompt ? <><Dot lane="text" /><span className="prompt">{inputs.prompt}</span></> : <span className="none">Text를 이으면 들어옴</span>}</Row>
            <Row name="비율">{locked.ratio ? <><Dot lane="model" />{ratioText(inputs.ratio)}</>
              : <Pick name="비율" value={inputs.ratio} options={(!image ? KT_RATIOS : listed ? ["auto", ...listed.ratios] : KT_IMAGE_RATIOS).map(ratio => [ratio, ratioText(ratio)] as const)}
                onPick={ratio => onConfig(card.id, image ? { imageRatio: ratio } : { ratio })} />}</Row>
            {!image && <Row name="길이">{locked.duration ? <><Dot lane="model" />{secondsText(inputs.duration)}</>
              : <Pick name="길이" value={String(inputs.duration)} options={DURATIONS.map(value => [value, value + "초"] as const)} onPick={value => onConfig(card.id, { duration: Number(value) })} />}</Row>}
            <Row name="해상도">{locked.resolution ? <><Dot lane="model" />{inputs.resolution}</>
              : <Pick name="해상도" value={inputs.resolution} options={plain(!image ? KT_RESOLUTIONS : listed?.resolutions ?? KT_IMAGE_SIZES)}
                onPick={resolution => onConfig(card.id, image ? { imageSize: resolution } : { resolution })} />}</Row>
            {image && <>
              <Row name="출력 형식">{locked.format ? <><Dot lane="model" />{inputs.format}</>
                : <Pick name="출력 형식" value={inputs.format} options={Object.entries(KT_FORMATS)} onPick={format => onConfig(card.id, { format })} />}</Row>
              <Row name="배경">{locked.background ? <><Dot lane="model" />{backgroundText(inputs.background)}</>
                : <Pick name="배경" value={inputs.background} options={Object.entries(KT_BACKGROUNDS)} onPick={background => onConfig(card.id, { background })} />}</Row>
              <Row name="생각 수준">{THINKING}</Row>
            </>}
            {real && inputs.ignored.length > 0 && <Row name="안 넘김">{inputs.ignored.map(spotlightParamLabel).join(", ")}</Row>}
            {real && <span className="scene-kt-once" role="status">{state === "filling" ? "KT에 입력하는 중 · KT 창을 건드리지 마세요" : "입력하는 동안 KT 창을 건드리지 마세요"}</span>}
          </div>
        </div>
      )}
      {asking?.fingerprint === fingerprint && (
        <HostConfirm label="KT 생성 요청" title={real ? "KT에 생성을 요청할까요?" : "KT에 생성을 요청할까요? (모의)"} confirmLabel="생성 요청" danger={false} accent
          onConfirm={() => { setAsking(null); const { blob } = asking; if (blob) void runKtSubmit(sceneId, card.id, inputs, (sent, again) => submitKt(sent, blob, again)); else if (!real) runKtMock(sceneId, card.id, "submit", inputs); }} onCancel={() => setAsking(null)}>
          <Summary inputs={inputs} picture={asking.picture} />
          <span className="scene-kt-once">{(real ? !!run?.attempt : mock.items.some(item => item.fingerprint === fingerprint)) ? "이미 등록한 값입니다. KT 큐에 한 번 더 등록합니다." : "KT 큐에 한 번만 등록합니다."}{real && " 비용이 들 수 있습니다."}</span>
        </HostConfirm>
      )}
    </>
  );
}
