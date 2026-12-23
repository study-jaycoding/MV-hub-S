// KT 노드 카드 본문(B안, Jay 2026-12-23) — 평소엔 작은 카드, 고르면 아래로 단추 막대와 설정이 펼쳐진다. 셸은 부모 소유, Fragment 만 반환.
//  ★모의 카드다. KT 에 접속하지 않고 파일도 보내지 않는다. 단추는 화면 속 상태만 바꾼다(lib/sceneKt).
import { useState, useSyncExternalStore, type ReactNode, type SyntheticEvent } from "react";
import {
  KT_DURATION, KT_IMAGE_ROLES, KT_MOCK_TARGETS, KT_RATIOS, KT_RESOLUTIONS,
  ktFingerprint, ktRunOf, resolveKtInputs, runKtMock, subscribeKtRuns, type KtInputs,
} from "../../../lib/sceneKt";
import { refThumbSrc } from "../../../lib/sceneMedia";
import type { SceneCard, SceneEdge, SceneKtCfg, ScenePortLane } from "../../../lib/scenes";
import { spotlightParamLabel } from "../../../lib/spotlightPromptConfig";
import { HostConfirm } from "../../common/HostConfirm";
import { SceneNodeIcon } from "../SceneNodeIcon";

const PORTS: Array<[ScenePortLane, string]> = [["model", "Model 입력"], ["ref", "Reference 입력\n이미지 한 장"], ["text", "Text 입력"]];
const DURATIONS = Array.from({ length: KT_DURATION.max - KT_DURATION.min + 1 }, (_, i) => String(KT_DURATION.min + i));
const MOCK_TIP = "모의\n화면 속 상태만 바꿈";
const OPEN_SHOT = <button type="button" className="scene-kt-open" disabled title="모의 카드라 열 KT 샷이 없음">KT 샷 열기</button>;
const ratioText = (ratio: string) => ratio === "adaptive" ? "자동" : ratio;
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
const plain = (values: readonly string[]) => values.map(value => [value, value] as const);

// 미리보기와 생성 요청 확인 창이 같은 값을 보인다 — 보이는 값 = 보낼 값
function Summary({ inputs, full }: { inputs: KtInputs; full: boolean }) {
  const thumb = thumbOf(inputs);
  return (
    <span className="scene-kt-summary">
      <Row name="대상 샷">{inputs.target?.label ?? "없음"}</Row>
      <Row name="모델">{inputs.model.label}{full && <small>{inputs.model.id}</small>}</Row>
      <Row name="옵션">{ratioText(inputs.ratio)} · {secondsText(inputs.duration)} · {inputs.resolution}</Row>
      <Row name="이미지">{inputs.image ? <>{thumb && <img src={thumb} alt="" />}{KT_IMAGE_ROLES[inputs.imageRole]}</> : "없음"}</Row>
      <Row name="프롬프트"><span className="prompt">{inputs.prompt || "없음"}</span></Row>
      {full && inputs.ignored.length > 0 && <Row name="안 넘김">{inputs.ignored.map(spotlightParamLabel).join(", ")}</Row>}
      {!full && <Row name="비용"><span className="warn">금액을 확인하지 못함</span></Row>}
    </span>
  );
}

export function KtCard({ card, sceneId, cardsById, edges, laneDelta, open, onConfig }: {
  card: SceneCard;
  sceneId: string;
  cardsById: ReadonlyMap<string, SceneCard>;
  edges: readonly SceneEdge[];
  laneDelta: (lane: ScenePortLane, card: SceneCard) => number;
  open: boolean; // 이 카드 하나만 골랐고 편집할 수 있을 때
  onConfig: (cardId: string, patch: SceneKtCfg) => void;
}) {
  const inputs = resolveKtInputs(card, cardsById, edges);
  const [dialog, setDialog] = useState<{ kind: "preview" | "submit"; fingerprint: string } | null>(null);
  const fingerprint = ktFingerprint(inputs);
  const run = useSyncExternalStore(subscribeKtRuns, () => ktRunOf(sceneId, card.id, fingerprint));
  const blocked = inputs.issues.length > 0;
  const state = blocked ? "none" : run ?? "ready";
  const thumb = thumbOf(inputs);
  const { locked } = inputs;
  // 창이 떠 있는 동안 값이 바뀌면 닫는다 — 본 값과 다른 값이 나가지 않게
  if (dialog && dialog.fingerprint !== fingerprint) setDialog(null);
  const shown = dialog?.fingerprint === fingerprint ? dialog.kind : null;
  const show = (kind: "preview" | "submit") => setDialog({ kind, fingerprint });

  return (
    <>
      <div className="scene-card-hd scene-card-hd-float scene-node-icon-label" role="img" aria-label="KT"><SceneNodeIcon kind="kt" size={16} /></div>
      <div className="scene-card-inner scene-kt-face">
        {state === "ready" && <>
          {thumb ? <img className="scene-kt-pic" src={thumb} alt="" draggable={false} /> : <div className="scene-kt-words">{inputs.prompt}</div>}
          <div className="scene-kt-foot">{inputs.target?.label}<small>{inputs.model.label}</small></div>
        </>}
        {state === "none" && <div className="scene-kt-state"><b>준비 안 됨</b><ul>{inputs.issues.map(issue => <li key={issue}>{issue}</li>)}</ul></div>}
        {state === "filled" && <div className="scene-kt-state"><span className="mark">✓</span><b>KT에 입력 끝</b><span>아직 생성 요청 안 함</span></div>}
        {state === "queued" && <div className="scene-kt-state"><span className="mark on">✓</span><b>KT 큐에 등록됨</b><span>결과는 KT 샷에서 확인</span>{OPEN_SHOT}</div>}
        {state === "unknown" && <div className="scene-kt-state unknown"><span className="mark">?</span><b>확인 필요</b><span>접수됐는지 모름</span>{OPEN_SHOT}</div>}
        {state === "failed" && <div className="scene-kt-state failed"><span className="mark">!</span><b>실패</b><span>생성 요청 안 됨</span></div>}
        <span className="scene-kt-mock" title={"모의 카드\nKT에 접속하거나 파일을 보내지 않음"}>모의</span>
      </div>
      {PORTS.map(([lane, title]) => (
        <span key={lane} className={"scene-port in lane-" + lane} data-role={lane} title={title} style={{ top: `calc(50% + ${laneDelta(lane, card)}px)` }} />
      ))}
      {open && (
        <div className="scene-kt-below" onMouseDown={stop} onClick={stop} onDoubleClick={stop}>
          <div className="scene-cardgen-bar">
            <button type="button" className="scene-kt-btn" onClick={() => show("preview")}>미리보기</button>
            <button type="button" className="scene-kt-btn" disabled={blocked || state === "unknown" || state === "queued"}
              title={MOCK_TIP} onClick={() => runKtMock(sceneId, card.id, "fill", inputs)}>KT에 입력만</button>
            <button type="button" className="scene-cardgen-go" disabled={blocked || state === "unknown"}
              title={MOCK_TIP} onClick={() => show("submit")}>KT 생성 요청</button>
          </div>
          <div className="scene-kt-pop">
            <Row name="대상 샷"><Pick name="대상 샷" value={card.ktCfg?.targetId ?? ""} options={KT_MOCK_TARGETS.map(item => [item.id, item.label] as const)}
              onPick={targetId => onConfig(card.id, { targetId })} /></Row>
            <Row name="모델">{locked.model && <Dot lane="model" />}{inputs.model.label}</Row>
            <Row name="이미지">{inputs.image ? <><Dot lane="ref" />{thumb && <img src={thumb} alt="" />}
              <Pick name="이미지 역할" value={card.ktCfg?.imageRole ?? inputs.imageRole} options={Object.entries(KT_IMAGE_ROLES)}
                onPick={role => onConfig(card.id, { imageRole: role as keyof typeof KT_IMAGE_ROLES })} /></> : <span className="none">Reference를 이으면 들어옴</span>}</Row>
            <Row name="프롬프트">{inputs.prompt ? <><Dot lane="text" /><span className="prompt">{inputs.prompt}</span></> : <span className="none">Text를 이으면 들어옴</span>}</Row>
            <Row name="비율">{locked.ratio ? <><Dot lane="model" />{ratioText(inputs.ratio)}</>
              : <Pick name="비율" value={inputs.ratio} options={KT_RATIOS.map(ratio => [ratio, ratioText(ratio)] as const)} onPick={ratio => onConfig(card.id, { ratio })} />}</Row>
            <Row name="길이">{locked.duration ? <><Dot lane="model" />{secondsText(inputs.duration)}</>
              : <Pick name="길이" value={String(inputs.duration)} options={DURATIONS.map(value => [value, value + "초"] as const)} onPick={value => onConfig(card.id, { duration: Number(value) })} />}</Row>
            <Row name="해상도">{locked.resolution ? <><Dot lane="model" />{inputs.resolution}</>
              : <Pick name="해상도" value={inputs.resolution} options={plain(KT_RESOLUTIONS)} onPick={resolution => onConfig(card.id, { resolution })} />}</Row>
          </div>
        </div>
      )}
      {shown === "preview" && (
        <HostConfirm label="KT에 보낼 값" title="KT에 보낼 값 (모의)" confirmLabel="닫기" cancelLabel={null} danger={false}
          onConfirm={() => setDialog(null)} onCancel={() => setDialog(null)}>
          <Summary inputs={inputs} full />
          {blocked && <span className="scene-kt-once warn">{inputs.issues.join(" · ")}</span>}
        </HostConfirm>
      )}
      {shown === "submit" && (
        <HostConfirm label="KT 생성 요청" title="KT에 생성을 요청할까요? (모의)" confirmLabel="생성 요청" danger={false} accent
          onConfirm={() => { setDialog(null); runKtMock(sceneId, card.id, "submit", inputs); }} onCancel={() => setDialog(null)}>
          <Summary inputs={inputs} full={false} />
          <span className="scene-kt-once">{state === "queued" ? "이미 등록한 값입니다. KT 큐에 한 번 더 등록합니다." : "KT 큐에 한 번만 등록합니다."}</span>
        </HostConfirm>
      )}
    </>
  );
}
