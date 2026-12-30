import { FolderIcon } from "../../FolderIcon";
import { memo, useEffect, useMemo, useState, useSyncExternalStore, type SyntheticEvent, type DragEvent, type MouseEvent } from "react";
import { DRAG_TYPES } from "../../../lib/dragTypes";
import { parseSceneFolderDrag, parseSceneSetTags, sceneSetTagsLine } from "../../../lib/sceneSet";
import type { SceneCard, SceneSetCfg, SceneSetFolder } from "../../../lib/scenes";
import { useDragEndReset } from "../../../lib/useDragEndReset";
import { ktShotSteps, SHOT_STEPS, type setShotDisplay, type KtCatalog } from "../../../lib/sceneKt";
import { watchKtCatalog } from "../../../lib/ktApi";
import { hubHasFeature, KT_OPTIONS_FEATURE, subscribeHubFeatures } from "../../../lib/hubFeatures";
import { useT } from "../../../lib/i18n";
import { Pick } from "./KtPick";

type ShotProps = {
  selected?: boolean;
  display?: ReturnType<typeof setShotDisplay>;
  catalog?: KtCatalog | null;
  setShot?: (id: string, shot?: SceneSetCfg["ktShot"]) => void;
};
const stop = (event: SyntheticEvent) => event.stopPropagation();

function SetShot({ card, display, catalog, setShot, selected }: ShotProps & { card: SceneCard }) {
  const t = useT();
  const [halfway, setHalfway] = useState("");
  const editable = !!setShot;
  const available = useSyncExternalStore(subscribeHubFeatures, () => hubHasFeature(KT_OPTIONS_FEATURE));
  const [hover, setHover] = useState(false);
  const [focused, setFocused] = useState(false);
  const watch = editable && available && (selected || hover || focused || !!halfway || catalog === undefined);
  useEffect(() => { if (watch) return watchKtCatalog(); }, [watch]);
  const shot = card.setCfg?.ktShot;
  const at = halfway || display?.url || "";
  const steps = useMemo(() => editable && catalog?.shots.length ? ktShotSteps(catalog, at) : [], [editable, catalog, at]);
  const pick = (key: string, i: number) => {
    if (i < 2) return setHalfway(key);
    const found = catalog?.shots.find(item => item.url === key);
    if (!found) return;
    setHalfway("");
    const [project, sequence, name] = found.names;
    setShot?.(card.id, { url: key, names: [project, sequence, name] });
  };
  const issue = !halfway && display?.issue;
  const message = issue || (editable && !catalog?.shots.length &&
    (catalog ? "KT에 샷이 없음" : catalog === null ? "KT 목록을 못 읽음" : "KT 목록을 읽는 중"));
  return <div className="scene-setnode-shot"
    onMouseEnter={() => setHover(true)} onMouseLeave={() => setHover(false)}
    onFocus={() => setFocused(true)} onBlur={event => setFocused(event.currentTarget.contains(event.relatedTarget))}
    onPointerDown={stop} onMouseDown={stop} onClick={stop} onDoubleClick={stop} onKeyDown={stop}>
    <span className="scene-setnode-label">{t("KT 샷")}
      {setShot && shot !== undefined && <button type="button" className="scene-setnode-clear" title={t("KT 샷 지우기")} onClick={() => setShot(card.id)}>×</button>}
    </span>
    {SHOT_STEPS.map((name, i) => {
      const step = steps[i];
      const pill = "scene-setnode-pill" + (i === 2 && issue ? " missing" : "");
      if (step) return <Pick key={name} className={pill} name={t(name)} options={step.options} value={step.value}
        placeholder={(!halfway && display?.names[i]) || t(name)} onPick={key => pick(key, i)} />;
      const label = display?.names[i];
      if (label) return <span key={name} className={pill} title={label}>{label}</span>;
      return i === 0 && <span key={name} className={issue ? pill + " missing" : "scene-setnode-pill ph"}>{t("KT 샷 고르기")}</span>;
    })}
    {halfway && display?.names.length === 3 && <span className="scene-setnode-current" title={display.names[2]}>{t("지금")} · {display.names[2]}</span>}
    {message && <span className={issue ? "scene-setnode-missing" : undefined}>{t(message)}</span>}
  </div>;
}

// 모양 = INPUT·OUTPUT 처럼 맨 위 자기 색 막대 + 물든 몸통, 값은 알약(Jay 2026-10-30 안 B).
// memo — 받은 값이 그대로면 다시 그리지 않는다(보드는 카드를 끄는 걸음마다 통째로 다시 그려진다 — ReferenceCard 의 주석 참고).
type SetCardEdit = {
  setFolder: (cardId: string, folder?: SceneSetFolder) => void;
  setTagsText: (cardId: string, tagsText: string) => void;
  flushPending: () => void;
  requestFit: (cardId: string) => void; // 태그를 다 치면 알약이 모두 보이게 카드를 늘린다(SceneBoard — 모델 노드와 같은 길)
  onOutPortDown: (e: MouseEvent, cardId: string) => void;
  onResizeDown: (e: MouseEvent, cardId: string) => void;
};

// 머리띠 — SET 글자 + 어셋 폴더면 옆에 알약(어두운 바탕·초록 ASSET·파일 수는 숫자만, 못 읽으면 ASSET 만 — Jay 2026-12-04 시안 A)
function SetBar({ folder, assetCount }: { folder?: SceneSetFolder; assetCount?: number | null }) {
  return (
    <div className="scene-card-hd setbar">
      SET
      {folder?.kind === "asset" && (
        <span className="scene-setnode-asset" title={`어셋 폴더\n${assetCount == null ? "파일 수 확인 불가" : `파일 ${assetCount}개`}`}>
          ASSET{assetCount != null && <b>{assetCount}</b>}
        </span>
      )}
    </div>
  );
}

//  읽기 형태(mode "read") — GPU 보기 모드의 덧판·숨은 측정 칸. 폴더·태그를 보기만(끌어 놓기·지우기·태그 고치기·포트 없음).
export const SetCard = memo(function SetCard(props: ShotProps & { assetCount?: number | null } & (({ card: SceneCard; mode?: "edit" } & SetCardEdit) | { card: SceneCard; mode: "read" })) {
  if (props.mode === "read") return <SetCardRead display={props.display} card={props.card} assetCount={props.assetCount} />;
  return <SetCardEditBody {...props} />;
});

function SetCardRead({ card, assetCount, display }: ShotProps & { card: SceneCard; assetCount?: number | null }) {
  const folder = card.setCfg?.folder;
  const tags = parseSceneSetTags(card.setCfg?.tagsText || "");
  return (
    <div className="scene-card-inner scene-setnode">
      <SetBar folder={folder} assetCount={assetCount} />
      <div className="scene-setnode-body">
        <div className="scene-setnode-folder">
          <span className="scene-setnode-label">폴더</span>
          {folder ? (
            <>
              <div className="scene-setnode-project" title={`${folder.projectName || (folder.kind === "asset" ? folder.project : folder.projectId)} / ${folder.path}`}>
                <span className="scene-setnode-icon">{folder.kind === "asset" ? <FolderIcon width={16} height={14} /> : "📁"}</span>
                <span className="scene-setnode-project-name">{folder.projectName || (folder.kind === "asset" ? folder.project : folder.projectId)}</span>
              </div>
              <div className="scene-setnode-steps" title={folder.path}>
                {(folder.path || "루트").split("/").map((step, i) => (
                  <span key={i} className="scene-setnode-step">
                    {i > 0 && <span className="scene-setnode-sep">›</span>}
                    <span className="scene-setnode-tag">{step}</span>
                  </span>
                ))}
              </div>
            </>
          ) : (
            <div className="scene-setnode-pill ph">
              <span className="scene-setnode-icon">📁</span>
              <span>폴더 끌어 놓기</span>
            </div>
          )}
        </div>
        <div className="scene-setnode-tags">
          <span className="scene-setnode-label">태그</span>
          <div className="scene-setnode-tagview">
            {tags.length ? (
              tags.map((tag) => (
                <span key={tag} className="scene-setnode-tag">
                  <i>#</i>
                  {tag}
                </span>
              ))
            ) : (
              <span className="scene-setnode-pill ph">
                <span className="scene-setnode-icon">#</span>
                <span>태그1, 태그2</span>
              </span>
            )}
          </div>
        </div>
        {display && <SetShot card={card} display={display} />}
      </div>
    </div>
  );
}

function SetCardEditBody({
  card,
  assetCount,
  display,
  catalog,
  selected,
  setShot,
  setFolder,
  setTagsText,
  flushPending,
  requestFit,
  onOutPortDown,
  onResizeDown,
}: { card: SceneCard; assetCount?: number | null } & ShotProps & SetCardEdit) {
  const [dragOver, setDragOver] = useState(false);
  const [editingTags, setEditingTags] = useState(false);
  useDragEndReset(dragOver, () => setDragOver(false)); // 이 칸 위에서 끌기를 취소하면 dragleave 가 오지 않는다
  const folder = card.setCfg?.folder;
  const tagsText = card.setCfg?.tagsText || "";
  // 알약 = 생성 카드로 실제 넘어가는 태그 그대로(쉼표·줄 나눔, 앞 # 떼기, 중복 제거 — lib/sceneSet). 저장 값은 친 글 그대로다.
  const tags = editingTags ? [] : parseSceneSetTags(tagsText);
  const acceptFolder = (e: DragEvent) => {
    if (![DRAG_TYPES.folder, DRAG_TYPES.assetFolder].some((type) => e.dataTransfer.types.includes(type))) return;
    e.preventDefault();
    e.stopPropagation();
    e.dataTransfer.dropEffect = "copy";
    setDragOver(true);
  };
  const dropFolder = (e: DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setDragOver(false);
    const parsed = parseSceneFolderDrag(e.dataTransfer.getData(DRAG_TYPES.assetFolder) || e.dataTransfer.getData(DRAG_TYPES.folder));
    if (!parsed) return;
    setFolder(card.id, parsed);
    requestFit(card.id); // 프로젝트·폴더 칩이 모두 보이게
  };
  const endTagEdit = () => {
    flushPending();
    setEditingTags(false);
    requestFit(card.id);
  };

  return (
    <>
      <div className="scene-card-inner scene-setnode">
        <SetBar folder={folder} assetCount={assetCount} />
        <div className="scene-setnode-body">
          <div
            className={`scene-setnode-folder${dragOver ? " drag-over" : ""}`}
            onDragEnter={acceptFolder}
            onDragOver={acceptFolder}
            onDragLeave={(e) => {
              e.stopPropagation();
              setDragOver(false);
            }}
            onDrop={dropFolder}
          >
            <span className="scene-setnode-label">폴더</span>
            {folder ? (
              // 프로젝트 칩 하나 + 폴더 단계마다 칩 하나 — 넘치면 줄을 바꿔 글이 잘리지 않는다(Jay 2026-11-02)
              <>
                <div className="scene-setnode-project" title={`${folder.projectName || (folder.kind === "asset" ? folder.project : folder.projectId)} / ${folder.path}`}>
                  <span className="scene-setnode-icon">{folder.kind === "asset" ? <FolderIcon width={16} height={14} /> : "📁"}</span>
                  <span className="scene-setnode-project-name">{folder.projectName || (folder.kind === "asset" ? folder.project : folder.projectId)}</span>
                  <button
                    type="button"
                    className="scene-setnode-clear"
                    title="폴더 설정 지우기"
                    onMouseDown={(e) => e.stopPropagation()}
                    onClick={(e) => {
                      e.stopPropagation();
                      setFolder(card.id, undefined);
                    }}
                  >
                    ×
                  </button>
                </div>
                <div className="scene-setnode-steps" title={folder.path}>
                  {(folder.path || "루트").split("/").map((step, i) => (
                    <span key={i} className="scene-setnode-step">
                      {i > 0 && <span className="scene-setnode-sep">›</span>}
                      <span className="scene-setnode-tag">{step}</span>
                    </span>
                  ))}
                </div>
              </>
            ) : (
              <div className="scene-setnode-pill ph">
                <span className="scene-setnode-icon">📁</span>
                <span>폴더 끌어 놓기</span>
              </div>
            )}
          </div>
          <div className="scene-setnode-tags">
            <span className="scene-setnode-label">태그</span>
            {editingTags ? (
              <input
                className="scene-setnode-pill edit"
                value={sceneSetTagsLine(tagsText)}
                placeholder="#태그1, #태그2"
                spellCheck={false}
                autoFocus
                onMouseDown={(e) => e.stopPropagation()}
                onChange={(e) => setTagsText(card.id, e.target.value)}
                onPaste={(e) => {
                  const text = e.clipboardData.getData("text/plain");
                  if (!/[\r\n]/.test(text)) return;
                  e.preventDefault(); // 한 줄 칸은 줄바꿈을 지워 태그가 합쳐진다 — 쉼표로 바꿔 넣는다
                  const line = sceneSetTagsLine(text);
                  if (document.execCommand("insertText", false, line)) return; // 입력 이벤트가 저장하고 Ctrl+Z 기록에도 남는다
                  const el = e.currentTarget;
                  el.setRangeText(line, el.selectionStart ?? el.value.length, el.selectionEnd ?? el.value.length, "end");
                  setTagsText(card.id, el.value);
                }}
                onKeyDown={(e) => {
                  if (e.key === "Enter") e.currentTarget.blur();
                }}
                onBlur={endTagEdit}
              />
            ) : (
              <div
                className="scene-setnode-tagview"
                role="button"
                tabIndex={0}
                title={"태그\n누르면 고친다 · 쉼표로 나눈다"}
                onMouseDown={(e) => e.stopPropagation()}
                onClick={() => setEditingTags(true)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") setEditingTags(true);
                }}
              >
                {tags.length ? (
                  tags.map((tag) => (
                    <span key={tag} className="scene-setnode-tag">
                      <i>#</i>
                      {tag}
                    </span>
                  ))
                ) : (
                  <span className="scene-setnode-pill ph">
                    <span className="scene-setnode-icon">#</span>
                    <span>태그1, 태그2</span>
                  </span>
                )}
              </div>
            )}
          </div>
          {display && <SetShot key={JSON.stringify(card.setCfg?.ktShot)} card={card} display={display} selected={selected} catalog={catalog} setShot={setShot} />}
        </div>
      </div>
      <span
        className="scene-port out lane-set"
        onMouseDown={(e) => onOutPortDown(e, card.id)}
        title={"세트 출력\n드래그 = 생성 카드 세트 입력(폴더·태그)에 연결"}
      />
      <span
        className="scene-resize"
        onMouseDown={(e) => onResizeDown(e, card.id)}
        title="드래그 = 크기 조절"
      />
    </>
  );
}
