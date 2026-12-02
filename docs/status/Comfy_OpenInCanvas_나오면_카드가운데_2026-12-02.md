---
status: active
updated: 2026-12-02
---

# Comfy [Open in canvas] 로 들어간 카드 — U 로 나오면 판 가운데 (가벼운 일, 2026-12-02)

owner: Claude(세션 862dae7f, 구현) · reviewer: 묶음 리뷰 때(dev 규칙) · status: **완료**(리뷰는 묶음 대상) · 작업 위치 = dev 폴더 직접 · 선행 = dev `793344e7` · 앞 작업 = [안쪽 바로](Comfy정보칸_영어단추_캔버스안쪽바로_2026-12-02.md) · [닫으면 보던 캔버스로](Comfy_OpenInCanvas_닫으면_보던캔버스로_2026-12-02.md)

## 검증 (12-02)
- 재현: 새 시험(판 1000×800, U 로 나옴)이 고치기 전엔 카드 가운데가 (100, 90) = 왼쪽 위 → 고친 뒤 (500, 400)·배율 1. 다시 평소처럼 들어갔다 나오면 카메라 그대로.
- 시험 기록: related `7b092f08`(6파일 282 passed) · build-lint `7a6885b3`(build)·`82059e8f`(lint:architecture) — 모두 exit 0.
- 확인 못 함: 실제 앱(5173) 화면 — 맞춤이 미끄러지듯 움직이는지(F 키와 같음) 포함, Jay 확인 몫.

## 요청 (Jay 12-02, 원문)
"캔버스에서 보기를 하고 u를 눌러서 나가면 이미지2처럼 맨 좌측 상단에 노드가 있다. 가운데에 있게 하자."

## 원인 (코드로 확인)
- [Open in canvas] 가 만드는 새 캔버스는 카드 하나를 (0,0)에 두고 카메라 값이 없다 → 판 기본 카메라에선 카드가 왼쪽 위 끝에 반쯤 걸린다. 안쪽에서 나오기(`ComfyInsideView` 의 U·경로 누르기 → `onExit`)는 안쪽 보기만 닫고 판 카메라는 건드리지 않는다.

## 바꾸는 것
- `SceneBoard`: [Open in canvas] 요청으로 들어간 카드면, 나올 때(`onExit`) 그 카드 하나에 F 키와 같은 맞춤(`frameRects`, 배율 상한 1.0)을 한 번 한다 → 판 가운데·100%(카드가 화면보다 크면 들어오게 줄임).
- 평소 카드 더블클릭·I 로 들어갔다 나오면 지금처럼 카메라 그대로(보던 자리 유지).
- 기억은 씬이 바뀌면 지운다(한 번만).

```vibe-intent
{
  "schema": 1,
  "id": "comfy-open-in-canvas-exit-center-2026-12-02",
  "root": "D:/ClaudeCode/MV-hub-S-dev",
  "owner": {"host": "claude", "session": "862dae7f-5b76-4605-91f8-ef31367174bf"},
  "risk": {"level": "minor", "reason": "Open in canvas 로 들어간 카드에서 나올 때 기존 F 맞춤 함수를 한 번 부름. 저장 형식·서버 변경 없음(카메라 저장은 F 와 같은 길), 커밋 되돌리기로 복구"},
  "goal": "Comfy 생성 정보의 Open in canvas 로 들어간 카드 안쪽에서 U(또는 경로 누르기)로 나오면 그 카드가 판 왼쪽 위 끝이 아니라 가운데 보인다. 평소 들어갔다 나오기는 카메라 그대로. (Jay 12-02)",
  "touched_paths": [
    "frontend/src/components/scene/SceneBoard.tsx",
    "frontend/tests/comfyCardIdleMini.test.tsx"
  ],
  "criteria": [
    {"id": "related", "success": "Open in canvas 요청으로 들어갔다 U 로 나오면 카드 가운데가 판(1000x800) 가운데·배율 1 · 다시 평소처럼 들어갔다 나오면 카메라 그대로 · 기존 Comfy 안쪽·카메라 시험 그대로. 확인: comfyCardIdleMini·comfyInsideView·comfyImportExportUi·comfyLoadOrder·sceneRound7·sceneNodeToolbar 통과", "failure": "왼쪽 위 그대로·평소 나오기에도 카메라가 움직임·회귀", "required": true, "verification": ["7b092f0868ba4e59aededf4f6f65876d"]},
    {"id": "build-lint", "success": "frontend build·lint:architecture 0", "failure": "타입·경계 오류", "required": true, "verification": ["7a6885b3fbad485ab7fbbeec339c2311", "82059e8f62f1452ba169c0eecef13960"]}
  ],
  "decisions": [
    {"choice": "나올 때 F 키 맞춤(frameRects, 상한 1.0)을 그 카드 하나에", "why": "있는 맞춤 함수 그대로(프롬프트 도크 빼기·카메라 저장 포함), 나올 때는 판 크기·카드 크기가 확정돼 있음", "alternative": "새 씬을 만들 때 카메라 값을 계산해 넣기", "revisit": "판 크기를 모르는 다른 창에서도 같은 맞춤이 필요할 때"},
    {"choice": "Open in canvas 로 들어간 경우만", "why": "Jay 요청 범위 — 평소 나오기는 보던 자리를 지키는 지금 동작이 맞음", "alternative": "모든 나오기에서 맞춤", "revisit": "Jay 가 평소 나오기에도 원할 때"}
  ],
  "evidence": {"target": {"kind": "worktree"}}
}
```
