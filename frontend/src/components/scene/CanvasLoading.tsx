/** 캔버스 본체 코드를 처음 불러오는 동안 — 가운데 로고 + 얇은 막대(Jay 12-16 시안 D-1, 글자 없음).
 *  글자는 화면에 안 보이고 읽기 도구용으로만 남긴다. 0.3초 넘게 걸릴 때만 보인다(scene.css). */
export function CanvasLoading({ label }: { label: string }) {
  return (
    <div className="canvas-loading" role="status">
      <img className="canvas-loading-logo" src={`${import.meta.env.BASE_URL}icon-192.png`} alt="" />
      <div className="canvas-loading-track"><i /></div>
      <span className="canvas-loading-label">{label}</span>
    </div>
  );
}
