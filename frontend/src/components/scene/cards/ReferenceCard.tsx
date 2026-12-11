// 레퍼런스 카드 본문 — SceneBoard 렌더 분할(R2). 셸은 부모 소유, Fragment 만 반환(규칙은 OutputCard 참고).
//  genData 는 이벤트 시점 참조라 조회 함수(getGen)로 받는다(ref 역참조 없이 최신값).
import type React from "react";
import { memo, useSyncExternalStore } from "react";
import { assetVersionsSnapshot, subscribeAssetVersions } from "../../../lib/assetVersions";
import type { SceneCard, SceneRef } from "../../../lib/scenes";
import type { Generation, InfoTarget, PreviewTarget } from "../../../types";
import {
  getRefServerStatusVersion,
  heldText,
  refHeldInfo,
  refJudged,
  refServerStatus,
  subscribeRefServerStatus,
} from "../../../lib/sceneAssetRelink";
import { refMediaSrc, refMediaType, refThumbSrc, refTypeLabel } from "../../../lib/sceneMedia";
import { MediaThumbnail } from "../../MediaThumbnail";
import { CloudOffIcon, CopyIcon, LinkOffIcon, PendingIcon } from "../../common/ViewIcons";

// 안내에 보일 파일 이름 — 이름이 없으면 경로 끝.
const refFileName = (r: SceneRef): string =>
  r.name || r.file_path.split("|").pop()?.split("/").pop() || r.file_path;

// memo — 받은 값이 그대로면 다시 그리지 않는다. 보드는 카드를 끄는 걸음마다 통째로 다시 그려지는데(2026-10-11 실측: 412장 씬에서
//  한 장만 끌어도 컴포넌트 651개), 움직이지 않은 카드까지 따라 그릴 까닭이 없다. 넘어오는 함수(getGen·onBroken·onOutPortDown)의
//  정체성을 안 바꾸는 것은 보드의 몫이다 — 바뀌면 전처럼 다시 그린다(낡은 함수를 쥐지 않는다).
type ReferenceCardView = {
  card: SceneCard;
  fill: boolean;
  workspaceId: string; // 서버 판정의 열쇠(캔버스 탭의 공간) — 자동 복구가 물을 때와 같은 값
  getGen: (id: string) => Generation | undefined;
  onInfo?: (target: InfoTarget) => void;
  onPreview?: (t: PreviewTarget) => void;
  thumbRatio?: number; // 한 장짜리 썸네일 비율(가로÷세로) — 보기 창 Layout 을 따를 때(Jay 12-10). 없으면 4:3(CSS)
};
// 읽기 형태(mode "read") — GPU 보기 모드의 덧판·숨은 측정 칸. 미리보기·정보만, 포트·다시 묻기(onBroken — 참조를 고칠 수 있다)는 없다.
type ReferenceCardProps =
  | (ReferenceCardView & {
      mode?: "edit";
      onOutPortDown: (e: React.MouseEvent, cardId: string) => void;
      onBroken?: (r: SceneRef) => void; // 그림이 끝내 안 떴다 — 옮겨졌을 수 있어 한 번 다시 묻는다(recheckBrokenRef)
    })
  | (ReferenceCardView & { mode: "read" });

export const ReferenceCard = memo(function ReferenceCard(props: ReferenceCardProps) {
  const { card, fill, workspaceId, getGen, onInfo, onPreview, thumbRatio } = props;
  const edit = props.mode === "read" ? null : props;
  // 그릴 때 읽는 두 저장소를 카드가 직접 듣는다 — 서버 판정(refServerStatus·refJudged: 빨간 빗금·'이 PC 에만' 표시)과 어셋 버전
  //  (refThumbSrc: 썸네일 주소). 전엔 보드가 듣고 통째로 다시 그려 줘서 따라 그려졌다 — memo 가 된 뒤에는 그 길이 끊긴다.
  useSyncExternalStore(subscribeRefServerStatus, getRefServerStatusVersion, getRefServerStatusVersion);
  useSyncExternalStore(subscribeAssetVersions, assetVersionsSnapshot, assetVersionsSnapshot);
  const single = (card.refs?.length ?? 0) <= 1;
  return (
    <>
      {/* 이름표 = 다른 노드처럼 카드 위에 뜬다(고를 때만, Jay 2026-10-30) — 그림 위 작은 글은 그림에 묻혔다 */}
      <div className="scene-card-hd scene-card-hd-float">{refTypeLabel(card.refs)}</div>
      {/* 내부 래퍼만 클리핑(둥근 모서리) — 포트는 이 밖이라 잡기 영역이 안 잘린다 */}
      <div className="scene-card-inner">
        <div className={"scene-card-body" + (single ? " single" : "") + (fill ? "" : " fit-contain")}>
          {(card.refs || []).map((r, i) => {
            const isVid = refMediaType(r) === "video";
            const isAud = refMediaType(r) === "audio";
            // missing = 서버 어디에도 없음(받은 사람) · local = 이 PC 안 사본에만 있음(가진 사람)
            const status = refServerStatus(workspaceId, r);
            const missing = status === "missing";
            // 판정 보류 = 못 이었고 이유가 있다 — 서버에 없음처럼 빨간 빗금 + 이유(Jay 2026-09-30)
            const held = status === "held" ? heldText(refHeldInfo(workspaceId, r)!) : null;
            const unlinked = missing || !!held;
            return (
              <div
                className="scene-refthumb"
                key={i}
                style={single && thumbRatio ? { aspectRatio: String(thumbRatio) } : undefined}
                // 줄마다 한 가지 — 이름 · 상태 · 해결 · 덧말 · 조작(캔버스의 설명 창 NodeTip 이 이 줄로 나눠 그린다, Jay 2026-10-30)
                title={
                  (r.name || `레퍼런스 ${i + 1}`) +
                  (missing
                    ? "\n서버에 없음\n휠클릭 = 정보"
                    : held
                      ? `\n${held.title}${held.detail ? ` — ${held.detail}` : ""}\n해결: ${held.fix}` +
                        `${held.more ? `\n${held.more}` : ""}\n휠클릭 = 정보`
                      : "\n더블클릭 = 큰 화면 · 휠클릭 = 정보")
                }
                data-tip-tone={missing ? "bad" : held ? (held.copy ? "warn" : "bad") : undefined}
                onMouseDown={(e) => {
                  if (e.button === 1) e.preventDefault(); // 휠클릭 자동스크롤 방지(정보는 auxclick 에서)
                }}
                onAuxClick={(e) => {
                  // 미들클릭 = 정보. asset 토큰(어셋/임포트/캡처) → 어셋창과 동일한 파일 정보 팝업,
                  //  생성물에서 온 레퍼런스(source_gen_id) → 생성 정보 팝업.
                  if (e.button !== 1) return;
                  e.preventDefault();
                  e.stopPropagation();
                  const fp = r.file_path || "";
                  if (fp.startsWith("asset:")) {
                    const [proj, path] = fp.slice(6).split("|");
                    if (proj && path) {
                      const mt = refMediaType(r);
                      onInfo?.({
                        kind: "file",
                        project: proj,
                        node: {
                          name: r.name || path.split("/").pop() || path,
                          type: mt === "video" ? "video" : mt === "audio" ? "audio" : "image",
                          path,
                        },
                        x: e.clientX,
                        y: e.clientY,
                      });
                      return;
                    }
                  }
                  const g = r.source_gen_id ? getGen(r.source_gen_id) : undefined;
                  if (g) onInfo?.({ kind: "generation", gen: g, x: e.clientX, y: e.clientY });
                }}
                onMouseEnter={
                  isVid
                    ? (e) => {
                        const v = e.currentTarget.querySelector("video");
                        if (v) {
                          v.muted = true; // React <video muted> 반영 버그 → 재생 직전 무음 강제
                          v.play().catch(() => {});
                        }
                      }
                    : undefined
                }
                onMouseLeave={
                  isVid
                    ? (e) => {
                        const v = e.currentTarget.querySelector("video");
                        if (v) {
                          v.pause();
                          v.currentTime = 0;
                        }
                      }
                    : undefined
                }
                onDoubleClick={(e) => {
                  e.stopPropagation();
                  if (unlinked) return; // 서버에 없거나 연결 안 돼 열 것이 없다
                  const url = refMediaSrc(r);
                  if (url) onPreview?.({ url, type: refMediaType(r), name: r.name || "레퍼런스" });
                }}
              >
                {missing ? (
                  // 서버가 방금 어디에도 없다고 확인했다 — 썸네일을 부르지 않는다(브라우저에 남은 옛 썸네일이
                  //  안내를 가리지 않게, Codex 2026-09-29). 한 장이면 이유와 파일 이름, 여러 장이면 아이콘만.
                  <>
                    <span className="scene-refthumb-ph off-server" />
                    {single ? (
                      <span className="scene-ref-offmsg">
                        <CloudOffIcon />
                        <b>서버에 없음</b>
                        <small>{refFileName(r)}</small>
                      </span>
                    ) : (
                      <span className="scene-ref-offmini">
                        <CloudOffIcon />
                      </span>
                    )}
                  </>
                ) : held ? (
                  // 판정 보류 — 서버에 없음과 같게 썸네일을 부르지 않는다(남은 옛 썸네일이 안내를 가리지 않게)
                  <>
                    <span className="scene-refthumb-ph off-server" />
                    {single ? (
                      <span className="scene-ref-offmsg">
                        {held.copy ? <CopyIcon /> : <LinkOffIcon />}
                        <b>{held.title}</b>
                        {held.detail && <span className="scene-ref-why">{held.detail}</span>}
                        <span className="scene-ref-why">{held.fix}</span>
                        <small>{refFileName(r)}</small>
                      </span>
                    ) : (
                      <span className="scene-ref-offmini">{held.copy ? <CopyIcon /> : <LinkOffIcon />}</span>
                    )}
                  </>
                ) : status === "incomplete" ? (
                  // 판정을 못 끝냈다(NAS 끊김 등) — 빨강 아님(없는지 모른다), 다음 시작·찾기 단추에 다시 묻는다
                  <>
                    <span className="scene-refthumb-ph" />
                    {single && (
                      <span className="scene-ref-checkmsg">
                        <PendingIcon />
                        <b>확인 못 함</b>
                        <span>NAS 연결 확인 뒤 레퍼런스 찾기</span>
                        <small>{refFileName(r)}</small>
                      </span>
                    )}
                  </>
                ) : (
                  <MediaThumbnail
                    thumb={refThumbSrc(r)}
                    isVideo={isVid}
                    // 오디오 = 생성 노드·어셋 탭과 같은 🎵 음표 타일(Jay 12-11) — 그림 썸네일을 부르다 빗금이 되지 않게
                    isAudio={isAud}
                    alt={isAud ? refFileName(r) : undefined}
                    src={refMediaSrc(r)}
                    keep // 씬을 다시 열 때 그림이 늦게 차지 않게(lib/keptThumbs)
                    fallback={
                      // 그림이 안 뜨는데 서버가 아직 판정 전이면 '확인 중'(아무 말 없는 빗금은 판정 전에만 남긴다)
                      !single || refJudged(workspaceId, r) ? (
                        <span className="scene-refthumb-ph" />
                      ) : (
                        <>
                          <span className="scene-refthumb-ph" />
                          <span className="scene-ref-checkmsg">
                            <PendingIcon />
                            <b>확인 중</b>
                            <small>{refFileName(r)}</small>
                          </span>
                        </>
                      )
                    }
                    onError={() => edit?.onBroken?.(r)}
                    retrySrcOnThumbError
                  />
                )}
                {unlinked ? null : isVid ? (
                  <span className="scene-refthumb-vid vid">▶</span>
                ) : isAud ? (
                  // 한 장 = 생성 노드처럼 가운데 흰 ▶ · 여러 장 칸 = 작은 ♪ 칩
                  single ? <span className="play-badge">▶</span> : <span className="scene-refthumb-vid aud">♪</span>
                ) : null}
                {status === "local" && (
                  <span
                    className="scene-ref-offmark"
                    role="img"
                    aria-label="서버에 없음"
                    title={"이 PC 에만 있음\n서버에 없음 — 다른 사람에게는 안 보입니다"}
                    data-tip-tone="warn"
                  >
                    <CloudOffIcon />
                  </span>
                )}
              </div>
            );
          })}
        </div>
      </div>
      {edit && (
        <span
          className="scene-port out"
          onMouseDown={(e) => edit.onOutPortDown(e, card.id)}
          title={"레퍼런스 출력\n드래그 = 생성 카드에 연결"}
        />
      )}
    </>
  );
});
