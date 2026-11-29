---
status: active
updated: 2026-11-26
---

# Comfy 카드 — 실행 단추 글자 Generate · '대기' 가운데 (2026-11-26)

owner: Claude(`5fbbfbaf`) · status: 완료(시험 기록 1개 — 3파일 66 passed·build·lint 0, 5173 눈 확인 남음) · touched_paths: 아래 계약 · updated: 2026-11-26

Jay(11-26, 5173 화면): "실행 글자만 Generate 로 변경, 아이콘은 그대로" · "대기는 가운데 있게". 생성 카드의 단추는 이미 Generate 라 Comfy 카드만 '실행 ▶' 이었다(`ComfyCard.tsx`). 실행 중 글자('실행 중')는 요청 밖이라 그대로.

```vibe-intent
{
  "schema": 1,
  "id": "comfy-card-generate-label-idle-center-2026-11-26",
  "root": "D:/ClaudeCode/MV-hub-S-dev",
  "owner": {"host": "claude", "session": "5fbbfbaf-6bec-41cd-a506-3ff7607f7494"},
  "risk": {"level": "minor", "reason": "Comfy 카드 단추 글자 한 곳과 대기 글자 위치 CSS 한 줄 — 동작·저장 변경 없음"},
  "goal": "Comfy 카드 밑 실행 단추 글자를 'Generate ▶' 로 바꾸고(실행 중 글자는 그대로), 대기 상태 글자를 카드 본문 남는 공간의 세로 가운데에 둔다.",
  "touched_paths": [
    "frontend/src/components/scene/cards/ComfyCard.tsx",
    "frontend/src/styles/scene.css",
    "frontend/tests/comfyInsideView.test.tsx"
  ],
  "criteria": [
    {"id": "label-center", "success": "frontend tests/comfyInsideView.test.tsx 통과(고른 Comfy 카드의 실행 단추 글자 = 'Generate ▶'), scene.css 의 .scene-comfynode-status.s-idle 에 margin-block:auto, npm run build·lint:architecture 종료 0", "failure": "단추 글자가 다르거나 빌드·경계 오류", "required": true, "verification": ["617cb59e4dac4374b3c0917822ec91c0"]}
  ],
  "decisions": [],
  "evidence": {"target": {"kind": "worktree"}}
}
```
