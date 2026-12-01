---
status: active
updated: 2026-12-01
---

# Comfy 공개 사본 가림 후속 — 목록이 아닌 choices 설명 행 (작은 고침, 2026-12-01)

owner: Claude(헤드 세션 46356923, 구현) · reviewer: Codex 배포 검토 `01a22cb7`(지적한 세션, 읽기 전용) · status: **완료**(시험 기록 choices-front `be2275e8` · choices-back `83d085bd` · build-lint `d1f20849` → 통합 검사 → dev ff · 확인은 다음 후보 배포 재검토에서) · 작업실 = `D:\ClaudeCode\work\comfy-fix`(브랜치 `codex/comfy-choices-fix`, 시작 = dev `9fe5cb38`) · 선행 = [공개 사본 가림 통합](Comfy_공개사본가림_통합_2026-12-01.md).

## 지적 (배포 검토, 후보 `d92561ad` NOT READY 중간 1)
- 새 공개 사본 함수가 설명 행의 `choices` 가 목록인지 보지 않고 돈다(`backend/app/services/comfy_public_params.py:236`). `params: [{"key":"7|count","choices":1}]` 같은 손상·위조 행 하나로 `TypeError` → 그 행이 든 공유 서버 공개 조회(`generation_rows.py:259`)·번들 수신(`publish.py:254`, `share.py:738`)이 실패. 프런트 `publicComfyConfig`(`comfyWorkflow.ts:326`)도 같은 모양(`(1).some` 오류) — 씬 정리(`scenes.ts cleanComfyCfg`)가 보통은 걸러 주지만 공용 함수 자체는 막지 않음.

## 고침
- 양쪽 같은 규칙: `choices` 가 있는데(null/없음 아님) 목록이 아니면 **그 설명 행을 공개 사본에서 뺀다**(숫자·불리언·객체·글자). 목록이면 지금 규칙 그대로. 본문·평탄 값·표시는 영향 없음, 두 번 적용 결과 같음.

```vibe-intent
{
  "schema": 1,
  "id": "comfy-public-choices-shape-2026-12-01",
  "root": "D:/ClaudeCode/MV-hub-S-dev",
  "owner": {"host": "claude", "session": "46356923-b93c-41d7-8cae-e4f4ac5ae43a"},
  "risk": {"level": "minor", "reason": "공개 사본 함수의 입력 형식 검사 한 줄(프런트·백엔드). 가림 규칙·저장 형식 변경 없음 — 손상 행이 조회를 멈추게 하던 것만 막음"},
  "goal": "Comfy 공개 사본(프런트 publicComfyConfig·백엔드 public_comfy_copy)에서 설명 행 choices 가 목록이 아니면(숫자·불리언·객체·글자) 예외 없이 그 설명 행만 공개 사본에서 빼고, 목록인 행과 본문·평탄 값·표시는 그대로이며 두 번 적용해도 같다. (Codex 배포 검토 01a22cb7 중간)",
  "touched_paths": [
    "frontend/src/lib/comfyWorkflow.ts",
    "backend/app/services/comfy_public_params.py",
    "frontend/tests/comfyPublicWorkflow.test.tsx",
    "backend/tests/test_comfy_publish_metadata.py"
  ],
  "criteria": [
    {"id": "choices-front", "success": "choices 가 1·true·객체·글자·2.5 인 설명 행이 든 cfg 를 publicComfyConfig 에 넣어도 던지지 않고 그 행만 빠지며 목록 choices 행은 남고 private 글자가 없고 두 번 적용 결과가 같고 원본은 그대로다. 확인: frontend tests/comfyPublicWorkflow.test.tsx 파일 전체 통과", "failure": "예외·정상 행 손실·원본 변경", "required": true, "verification": ["be2275e8314c4f42a2f2034e6c271dbc"]},
    {"id": "choices-back", "success": "같은 다섯 형식을 public_comfy_copy 에 넣어도 던지지 않고 그 행만 빠지며 목록 행은 남고 멱등·원본 불변. 확인: backend tests/test_comfy_publish_metadata.py 파일 전체 통과", "failure": "공개 조회·수신 예외·정상 행 손실", "required": true, "verification": ["83d085bd047248dda23d1cb9c6f63808"]},
    {"id": "build-lint", "success": "frontend build·lint:architecture 0, check_code_map 문서에 없는 것 0, gen_inventory --check 통과", "failure": "타입·경계·코드 지도·생성 목록 낡음", "required": true, "verification": ["d1f20849809a468cacaa0dc2b8df1113"]}
  ],
  "decisions": [
    {"choice": "목록이 아닌 choices 설명 행은 공개 사본에서 뺀다(양쪽 같은 규칙)", "why": "설명 행은 표시용 사본이라 빼도 실행·재실행에 영향 없음 · 모양을 고쳐 추측하는 것보다 닫힌 쪽이 안전 · 한 행이 공개 목록 조회를 멈추면 안 됨", "alternative": "choices 만 지우고 행 유지 · 예외로 거절", "revisit": "—"}
  ],
  "evidence": {
    "target": {"kind": "revision", "revision": "e00429e6c0dab5cde7e76c2f261523f934eeb9dd"}
  }
}
```
