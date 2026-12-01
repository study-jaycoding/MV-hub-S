// 모델 노드 카드 본문 — SceneBoard 렌더 분할(R2). 셸은 부모 소유, Fragment 만 반환(규칙은 OutputCard 참고).
import type React from "react";
import { memo } from "react";
import { modelAllowed } from "../../../lib/modelPolicyCore";
import { useModelPolicy } from "../../../lib/modelPolicy";
import type { SceneCard } from "../../../lib/scenes";
import { spotlightParamLabel, spotlightValueLabel } from "../../../lib/spotlightPromptConfig";
import { normalizeSeedanceDraftParams } from "../../../lib/seedanceDraft";
import { SVG_REF_MESSAGE } from "../../../lib/svgReference";

// 읽기 형태(mode "read") — GPU 보기 모드의 덧판·숨은 측정 칸이 쓴다. 변경 콜백을 받지 않고 포트·크기 손잡이를 그리지 않는다.
// svgRefBlocked — GPT 2.6 SVG 인데 연결된 생성카드에 참조 이미지가 붙어 CLI 가 거절할 때 보드가 켠다('SVG + 참조 불가' 알약).
type ModelCardProps =
  | { mode?: "edit"; card: SceneCard; svgRefBlocked?: boolean; onOutPortDown: (e: React.MouseEvent, cardId: string) => void; onResizeDown: (e: React.MouseEvent, cardId: string) => void }
  | { mode: "read"; card: SceneCard; svgRefBlocked?: boolean };

// memo — 받은 값이 그대로면 다시 그리지 않는다(보드는 카드를 끄는 걸음마다 통째로 다시 그려진다 — ReferenceCard 의 주석 참고).
//  그룹 사용 모델(정책)은 아래 useModelPolicy 가 직접 듣는다.
export const ModelCard = memo(function ModelCard(props: ModelCardProps) {
  const { card } = props;
  const edit = props.mode === "read" ? null : props;
  // 그룹 사용 모델 — 저장된 모델을 못 쓰면 값은 그대로 두고 '사용 불가'만 표시(Render 는 이 카드를 건너뛴다).
  const policy = useModelPolicy();
  const blocked = !!card.modelCfg?.model && !modelAllowed(policy, card.modelCfg.model);
  const draft = !!card.modelCfg?.model && normalizeSeedanceDraftParams(card.modelCfg.model, card.modelCfg.params ?? {}).draft === true;
  return (
    <>
      {/* 모델 노드 — 설정한 모델 정보 표시. (더블클릭 모델피커는 후속 단계) */}
      <div className="scene-card-hd model scene-card-hd-float">Model</div>
      <div className="scene-card-inner scene-modelnode">
        {card.modelCfg?.model ? (
          <div className="scene-modelnode-body">
            {/* 상단 중앙 = 모델명·타입, 아래 = 설정한 옵션 전부(라벨: 값) */}
            <div className="scene-modelnode-head">
              <div className="scene-modelnode-name">
                {card.modelCfg.modelName || card.modelCfg.model}
              </div>
              {card.modelCfg.type && (
                <div className="scene-modelnode-type">{card.modelCfg.type}</div>
              )}
              {blocked && (
                <div
                  className="scene-modelnode-blocked"
                  title={`사용 불가\n${policy.groupName ? `'${policy.groupName}' 그룹` : "이 그룹"}에서 쓸 수 없는 모델\n더블클릭 = 다른 모델 고르기`}
                  data-tip-tone="bad"
                >
                  사용 불가
                </div>
              )}
              {props.svgRefBlocked && (
                <div className="scene-modelnode-blocked" title={`${SVG_REF_MESSAGE}\n더블클릭 = 출력 형식 바꾸기`} data-tip-tone="bad">
                  SVG + 참조 불가
                </div>
              )}
            </div>
            {card.modelCfg.params && Object.keys(card.modelCfg.params).length > 0 && (
              <div className="scene-modelnode-params">
                {Object.entries(card.modelCfg.params).map(([k, v]) => (
                  <div key={k} className="scene-modelnode-param">
                    <span className="k">{spotlightParamLabel(k)}</span>
                    <span className="v">
                      {spotlightValueLabel(String(v), k)}
                      {k === "resolution" && draft && <span className="scene-modelnode-draft">Draft</span>}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </div>
        ) : (
          <div className="scene-modelnode-body">
            <div className="scene-modelnode-empty">모델 설정</div>
          </div>
        )}
      </div>
      {edit && (
        <>
          <span
            className="scene-port out"
            onMouseDown={(e) => edit.onOutPortDown(e, card.id)}
            title={"모델 출력\n드래그 = 생성 카드 모델 입력에 연결"}
          />
          <span
            className="scene-resize"
            onMouseDown={(e) => edit.onResizeDown(e, card.id)}
            title="드래그 = 크기 조절"
          />
        </>
      )}
    </>
  );
});
