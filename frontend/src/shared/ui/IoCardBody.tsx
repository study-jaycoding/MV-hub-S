import type { sceneIoDisplay } from "../../lib/sceneIoDisplay";

/** 실제 카드와 숨은 측정 칸이 함께 쓰는 읽기 본문. 편집 도구와 포트는 카드가 맡는다. */
export function IoCardBody({ display }: { display: ReturnType<typeof sceneIoDisplay> }) {
  return (
    <div className={"scene-card-inner scene-portnode " + display.direction + " oc-" + display.tone}>
      <div className={"scene-card-hd port" + display.direction}>{display.title}</div>
      <div className="scene-portnode-body">
        <div className="scene-portnode-val">
          {display.placeholder ? <span className="scene-portnode-valph">{display.text}</span> : display.text}
        </div>
      </div>
    </div>
  );
}
