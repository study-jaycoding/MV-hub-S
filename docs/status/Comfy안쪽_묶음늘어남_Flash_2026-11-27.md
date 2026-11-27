---
status: active
updated: 2026-11-27
---

# Comfy 안쪽 보기 — 밖에서 이은 만큼 묶음 칸이 늘어남 · Seedance 2.5 Flash 그림 묶음 허용 (2026-11-27)

owner: Claude(세션 `6921aeb4`) · reviewer: 묶음 검토 때(dev 빠른 수정 규칙 — 보기만 바꾸는 작은 변경 + 허용 목록 한 줄) · status: 완료 · touched_paths: 아래 계약 · updated: 2026-11-27

앞선 작업: [2B·보강·2C 통합](Comfy안쪽보기_2BC_통합_2026-11-27.md) · [입력점 글씨 빼기·알약 메뉴](Comfy입력점_알약메뉴_2026-11-27.md).

## 요청과 결정 (Jay 11-27)

- Jay(5173, 빈 칸 → 우클릭 Multimodal 시험): 모델이 Seedance 2.5 Flash 일 때 그림 묶음 메뉴가 흐림 → 원인 = 허용 목록에 Flash 없음(ComfyUI master `comfy_api_nodes/nodes_bytedance.py:3000` 의 V2 옵션 'Seedance 2.5 Flash' 는 2.5·Draft 와 같은 `_seedance25_reference_inputs`, V1 클래스엔 없음). 모델을 바꾸니 작동 확인 → "원래 comfy 에서는 이미지가 추가되면 밑에 연결할 수 있는 게 또 하나 생기고(연결되는 개수만큼) 여기서는 하나만 더 생기고 밑에는 안 생긴다. 이것도 컨피처럼 되게 수정하자".
- 보기: 안쪽의 늘어나는 묶음은 **파일에 꽂힌 칸 + 밖에서 이어 실행 때 들어갈 칸(실행 배정 `comfyMediaAssignment` 와 같은 줄) + 빈 칸 하나**. 밖에서 들어갈 칸은 흐리지 않게, 이름 옆에 들어갈 미디어 이름. 저장·실행·`comfyActiveGraph` 는 그대로(보기용 줄은 저장하지 않음).
- 허용: V2 의 그림 묶음 확인 목록에 'Seedance 2.5 Flash' 를 더한다(JB2 '확인한 옵션만' 그대로 — 원본 구조 확인).

```vibe-intent
{
  "schema": 1,
  "id": "comfy-inside-grow-flash-2026-11-27",
  "root": "D:/ClaudeCode/MV-hub-S-dev",
  "owner": {"host": "claude", "session": "6921aeb4-9561-44ad-9676-3a5a7ed727eb"},
  "risk": {"level": "minor", "reason": "안쪽 보기에 보기용 줄을 더하고(저장·실행 경로 불변, 실행 배정 계산을 읽기만), 그림 묶음 허용 목록에 원본으로 구조를 확인한 옵션 하나를 더한다. 되돌리기 쉬움"},
  "goal": "Comfy 안쪽 보기의 늘어나는 묶음(Autogrow)이 밖에서 Multimodal 로 이어 실행 때 들어갈 미디어 수만큼 칸을 보이고 그 아래 빈 칸 하나를 더 보이며(ComfyUI 처럼), V2 Seedance Reference 의 'Seedance 2.5 Flash' 옵션에서도 그림 묶음에 미디어를 넣을 수 있게 한다. (Jay 11-27 '이것도 컨피처럼 되게 수정하자')",
  "touched_paths": [
    "frontend/src/components/scene/SceneBoard.tsx",
    "frontend/src/components/scene/ComfyInsideView.tsx",
    "frontend/tests/comfyInsideView.test.tsx",
    "backend/app/services/comfy_workflow.py",
    "backend/tests/test_comfy_router.py"
  ],
  "criteria": [
    {"id": "inside-grow", "success": "밖에서 배정된 묶음 칸(실행 배정 줄과 같은 칸 이름)이 안쪽에 차례로 보이고 이름 옆에 미디어 이름, 흐리지 않음, 그 아래 빈 칸 하나 · 배정이 없으면 지금처럼 빈 칸 하나 · 묶음 이름 끝까지 차면 빈 칸 없음 · 기존 안쪽 시험 통과. 확인: frontend tests/comfyInsideView.test.tsx 파일 전체 통과", "failure": "칸이 안 늘거나, 실행 배정과 다른 칸 이름, 빈 칸이 둘 이상", "required": true, "verification": ["050a9d9f57564073825622842fa3968d"]},
    {"id": "flash-allowed", "success": "image_group_supported 가 V2 'Seedance 2.5 Flash' 의 model.reference_images 를 허용하고 V1 클래스의 같은 이름은 허용하지 않으며 기존 Comfy 라우터 시험 통과. 확인: backend tests/test_comfy_router.py 전체 통과", "failure": "Flash 가 계속 막히거나 V1 에 잘못 열림", "required": true, "verification": ["66b07a2cef754f1da05b383017923d71"]},
    {"id": "frontend-full", "success": "frontend 전체 vitest 통과 · npm run build · lint:architecture 종료 0", "failure": "다른 화면 회귀·타입·경계 오류", "required": true, "verification": ["940de7d5fec8463896e371dc46c3e6dd"]}
  ],
  "decisions": [
    {"choice": "보기 줄은 안쪽 화면에서만 실행 배정(comfyMediaAssignment)을 읽어 그린다 — comfyActiveGraph(실행·후보 공유)는 그대로", "why": "실행이 실제로 넣을 칸과 같은 이름을 보여 주면서 실행 경로를 건드리지 않는다", "alternative": "comfyActiveGraph 에 밖 배정을 넣기", "revisit": "다른 화면(입력 목록)도 같은 늘어남을 보여야 할 때"},
    {"choice": "Flash 는 확인 목록에 이름으로 더함(구조 규칙으로 넓히지 않음)", "why": "JB2 '확인한 옵션만' 결정 유지 · 원본에서 같은 입력 함수 확인", "alternative": "두 클래스의 IMAGE 묶음 전체 허용", "revisit": "새 Seedance 옵션이 또 생길 때"}
  ],
  "evidence": {"target": {"kind": "worktree"}}
}
```

## 결과 (2026-11-27)

- 시험 기록: inside-grow `050a9d9f` · flash-allowed `66b07a2c` · frontend-full `940de7d5`(전체 vitest·build·lint:architecture) · `guard check --stage implement` 통과(minor).
- 재현(고치기 전): dev 규칙으로 `image_group_supported` 를 돌리면 2.5·Draft·2.0 = 허용, **2.5 Flash 만 거절**.
- 미확인: Jay 5173 눈 확인 · 백엔드 한 줄이라 Flash 허용은 test_dev 를 다시 켜야 반영 · Flash 로 실제 Cloud 생성(유료)은 안 돌림.
