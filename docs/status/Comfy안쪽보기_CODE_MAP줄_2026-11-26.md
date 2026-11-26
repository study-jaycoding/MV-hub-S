---
status: active
updated: 2026-11-26
---

# Comfy 카드 안쪽 보기 — CODE_MAP 줄 더하기 (2026-11-26)

owner: Claude(`5fbbfbaf`) · status: 완료(`check_code_map.py` 문서에 없는 것 0·저장소에 없는 것 0) · touched_paths: 아래 계약 · updated: 2026-11-26

[1A·1B dev 통합 기록](Comfy안쪽보기_1A1B_통합_2026-11-26.md)에서 다른 작업의 미커밋 CODE_MAP 과 겹치지 않게 미뤄 둔 새 파일 3개(`ComfyInsideView.tsx`·`comfyWorkflow.ts`·`styles/comfy-inside.css`)의 줄을 통합 직후 더한다. 문서 한 파일만 바꾼다.

```vibe-intent
{
  "schema": 1,
  "id": "comfy-inside-code-map-2026-11-26",
  "root": "D:/ClaudeCode/MV-hub-S-dev",
  "owner": {"host": "claude", "session": "5fbbfbaf-6bec-41cd-a506-3ff7607f7494"},
  "risk": {"level": "minor", "reason": "코드 지도 문서에 새 파일 3줄과 styles 파일 수만 더한다 — 제품 동작 변경 없음"},
  "goal": "docs/CODE_MAP.md 에 Comfy 안쪽 보기 새 파일 3개(ComfyInsideView.tsx·comfyWorkflow.ts·styles/comfy-inside.css)의 책임 줄을 더해 tools/check_code_map.py 가 '문서에 없는 것 0'이 되게 한다.",
  "touched_paths": ["docs/CODE_MAP.md"],
  "criteria": [
    {"id": "code-map-complete", "success": "python tools/check_code_map.py 가 '문서에 없는 것 0개'·'저장소에 없는 것 0개'를 출력하고 종료 0", "failure": "새 파일이 문서에 없거나 없는 파일 이름이 문서에 남음", "required": true, "verification": ["fd496547c5294dca9edb99feaac9d2d7"]}
  ],
  "decisions": [],
  "evidence": {"target": {"kind": "worktree"}}
}
```
