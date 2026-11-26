---
status: active
updated: 2026-11-27
---

# Comfy 카드 안쪽 보기 — 칸 순서를 ComfyUI 규칙(칸 종류)으로 (2026-11-27)

owner: Claude(`5fbbfbaf`) · status: 완료(시험 기록 2개 — 2파일 78 passed·build·lint:architecture 0, 리뷰는 dev 묶음 검토 때 · 5173 눈 확인 남음) · touched_paths: 아래 계약 · updated: 2026-11-27

Jay(11-27, 5173 화면 2장): MiniMax H3 Reference to Video 노드가 허브에서는 clip·prompt·width·height·length·vae·audio_vae·ref_images… 순서로 나온다. ComfyUI 에서는 clip·vae·audio_vae·ref_images… 다음에 prompt·width·height·length 순서다 → "순서 고치기".

- 원인(코드 확인): `comfyDisplayOrder` 가 '선이 꽂힌 칸 먼저'로 나눈다(`frontend/src/lib/comfyWorkflow.ts:43`). 이 노드는 prompt·width·height·length 에도 선이 꽂혀 있어서 위로 올라왔다. [11-26 기록](Comfy안쪽보기_목록칸_칸순서_2026-11-26.md) ③ 의 "ComfyUI 처럼 연결 칸 먼저"는 틀린 이해였다. 정정한다.
- ComfyUI 규칙(1차 자료):
  - 공식 프런트 `src/services/litegraphService.ts` 의 addInputs 는 정의 순서(`nodeDefOrderingUtil.ts` getOrderedInputSpecs, 필수→선택)로 칸을 만든다. 값 칸(위젯)도 소켓을 받는다.
  - 화면에서는 선만 받는 칸이 위 줄, 값 칸은 선이 꽂혀도 아래 값 자리에 그려진다. 이 부분은 Jay 의 ComfyUI 화면으로 확인했다. 그리는 코드는 미확인.
- 고침(순서만): 선 꽂힌 칸 무리 안에서 선 전용 칸 → 값 칸(INT·FLOAT·STRING·BOOLEAN·COMBO·DYNAMICCOMBO) 순서로 놓는다. 늘어나는 칸(`ref_images.ref_image_0`)은 정의에 이름이 없으면 묶음 이름(`ref_images`)의 정의 자리·종류를 따른다. 노드 정보가 없으면 지금처럼(파일 순서).
- 남는 차이: 허브는 선 꽂힌 값 칸을 위 줄(선 칸 자리)에 그린다. 그래서 선 꽂힌 값 칸과 안 꽂힌 값 칸이 정의 순서상 섞여 있는 노드에서는 ComfyUI 와 순서가 다를 수 있다. 그리기·선 위치 계산을 바꿔야 하는 일이라 이번 범위 밖이다. 빈 늘어나는 칸(ref_image_2 등)은 API 에 없어 보이지 않는다(묶음 2).

```vibe-intent
{
  "schema": 1,
  "id": "comfy-inside-order-widget-kind-2026-11-27",
  "root": "D:/ClaudeCode/MV-hub-S-dev",
  "owner": {"host": "claude", "session": "5fbbfbaf-6bec-41cd-a506-3ff7607f7494"},
  "risk": {"level": "minor", "reason": "안쪽 화면에 그리는 칸 순서만 바꾼다 — 실행 주입·값·노출 저장·원본 그래프는 그대로"},
  "goal": "안쪽 노드의 칸 순서를 ComfyUI 처럼 선 전용 칸 먼저, 선이 꽂힌 값 칸은 그 뒤로 놓고, 늘어나는 칸은 묶음 이름의 정의 자리를 따르게 한다.",
  "touched_paths": [
    "frontend/src/lib/comfyWorkflow.ts",
    "frontend/tests/comfyWorkflow.test.ts"
  ],
  "criteria": [
    {"id": "order", "success": "frontend tests/comfyWorkflow.test.ts·tests/comfyInsideView.test.tsx 통과 — 정보가 있으면 선 전용 칸 → 선 꽂힌 값 칸 → 안 꽂힌 값 칸, 각 무리 안은 정의 순서, 늘어나는 칸은 묶음 자리, 정보 없으면 연결 칸 먼저·파일 순서, 원본 그래프는 그대로", "failure": "MiniMax 순서가 ComfyUI 와 다르거나 기존 순서·선 위치 시험이 깨짐", "required": true, "verification": ["8351cfb4774549a3b69d8a42406b9621"]},
    {"id": "regression-build", "success": "frontend npm run build·lint:architecture 종료 0", "failure": "타입·경계 오류", "required": true, "verification": ["861ad3e7f75e462a8fbf515706e983d2"]}
  ],
  "decisions": [],
  "evidence": {"target": {"kind": "worktree"}}
}
```
