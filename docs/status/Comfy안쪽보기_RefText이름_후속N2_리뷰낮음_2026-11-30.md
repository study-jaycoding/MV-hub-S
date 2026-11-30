---
status: draft
updated: 2026-11-30
---

# Comfy 안쪽 Ref·Text 이름 바꾸기 후속 N2 — 재확인 리뷰 남은 낮음 4건 (2026-11-30)

owner: Codex(구현 `01a22ad6`, 이름 바꾸기 구현 세션 이어서) · reviewer: 총괄 Claude `4f99e4b4`(구현 안 함 — 가벼운 일 리뷰 1번) · status: 완료(dev 통합 — 아래) · 작업실 `D:\ClaudeCode\work\comfy-rename`(기준 dev `e4ff4ee0`) · 근거 = [이름 바꾸기 기록](Comfy안쪽보기_RefText이름_2026-11-30.md) 재확인 리뷰(`e25261f4`, PASS) 남은 낮음 1~4 — 배포 전 낮음도 고친다는 Jay 규칙. 저장 형식·실행 배정·전환 규칙은 바꾸지 않는다.

문제(리뷰어 코드 확인):
1. 이름 누름 기록(`namePress`)은 viewport `onPointerDown` 에서만 갱신 — 점 단추(`comfy-inside-dot`)는 pointerdown 전파를 막아(`ComfyInsideView.tsx` 점 단추 두 곳) 기록이 낡은 채 남는다. 같은 이름을 천천히 두 번 누른 뒤 점 단추를 더블클릭하면 그 dblclick 이 viewport 로 올라와 낡은 기록으로 이름 편집이 열리고 선택이 바뀐다(쓰기 없음).
2. 복수 선택 중 **선택 밖** 노드 이름을 더블클릭하면, 누르기 전 `selected.size > 1` 로 막혀 첫 시도가 거절된다(첫 누름이 그 노드 하나로 선택을 바꾸므로 열려야 함).
3. 저장된 label 이 마침 자기 기본 이름과 같은 노드(삭제로 번호가 당겨진 경우)에서 바꾸지 않고 Enter·blur 하면 label 삭제 쓰기·Undo 1 이 생긴다(r2 '같은 이름 = 기록 0' 과 어긋남).
4. 넘침 측정이 `scrollWidth > clientWidth` 라 숨은 상태(25% 이하 축소 등)에서 처음 그려진 긴 이름은 0 으로 재져 확대 뒤에도 흐림 없이 잘리기만 한다.

```vibe-intent
{
  "schema": 1,
  "id": "comfy-input-rename-n2-2026-11-30",
  "root": "D:/ClaudeCode/MV-hub-S-dev",
  "owner": {"host": "codex", "session": "01a22ad6-208d-7f40-a313-ccc443f89c0a"},
  "risk": {"level": "minor", "reason": "안쪽 보기 더블클릭 판정·이름 확정의 무변경 판정·밖 이름 넘침 측정만 고친다 — 저장 형식·실행 배정·전환 규칙·label 규칙 변경 없음"},
  "goal": "이름 바꾸기 재확인 리뷰의 남은 낮음 4건을 고친다: 낡은 누름 기록으로 엉뚱한 이름 편집이 열리지 않게, 복수 선택 밖 노드 이름은 첫 더블클릭에 열리게, 보이는 이름 그대로 확정하면 저장·기록 0, 숨은 상태에서 처음 그려진 긴 이름도 넘침 흐림이 맞게. 저장 형식·실행·전환 규칙은 그대로.",
  "touched_paths": [
    "frontend/src/components/scene/ComfyInsideView.tsx",
    "frontend/src/features/canvas/useCanvasSession.ts",
    "frontend/src/components/scene/cards/ComfyCard.tsx",
    "frontend/tests/comfyInsideView.test.tsx",
    "frontend/tests/canvasComfyCommands.test.tsx"
  ],
  "criteria": [
    {"id": "n2-press", "success": "viewport 안의 모든 pointerdown(점 단추처럼 전파를 막는 곳 포함)이 이름 누름 기록을 갱신·비움 → 같은 이름을 천천히 두 번 누른 뒤 점 단추 더블클릭 = 편집 시작 0·선택 변화 0 · 기존 '실제 순서 누름 두 번 → viewport dblclick = 편집 한 번'·거절 사례 그대로. 확인: frontend tests/comfyInsideView.test.tsx 파일 전체 통과", "failure": "점 단추·다른 요소 더블클릭으로 이름 편집이 열림, 실제 순서 더블클릭이 안 열림", "required": true, "verification": ["a51478ce7a1b4199bf7d0b2e25676c58"]},
    {"id": "n2-multi", "success": "복수 선택 중 선택 밖 노드 이름 더블클릭 = 첫 시도에 그 노드 하나 선택 + 편집 시작 · 복수 선택 안의 노드 이름 더블클릭 = 시작 0(r4 복수 선택 규칙). 확인: frontend tests/comfyInsideView.test.tsx 파일 전체 통과", "failure": "선택 밖 노드 첫 더블클릭 거절, 복수 선택 안에서 편집 시작", "required": true, "verification": ["7d112d1200194784abc630871e89e90a"]},
    {"id": "n2-same", "success": "보이는 이름과 같은 값으로 Enter·blur·flush = 저장·Undo 기록 0(저장된 label 이 자기 기본 이름과 같은 노드 포함) · 다른 사용자 이름이 있는 노드에 자기 기본 이름 입력 = label 삭제 한 번 저장·Undo 한 번(기존 시험 그대로) · 잘못된 원문 label 보존 그대로. 확인: frontend tests/canvasComfyCommands.test.tsx 파일 전체 통과", "failure": "같은 이름 확정에 쓰기·기록, 정규화 회귀, 잘못된 원문 삭제", "required": true, "verification": ["e365b8c04d164632bce2cb9e88505a3b"]},
    {"id": "n2-measure", "success": "밖 이름 넘침 판정이 숨은 상태(display:none 조상)에서 처음 그려져도 맞음(긴 이름 = data-overflow, 짧은 이름 = 없음) · 측정은 이름(글자)이 바뀔 때만, 카드 이동·매 프레임 0 · 레이아웃을 강제하지 않는 방식 권장(계산된 글꼴로 글자 폭 재기) · mask·backdrop-filter·will-change 없음 그대로. 확인: frontend tests/comfyInsideView.test.tsx 파일 전체 통과", "failure": "숨은 상태 첫 그리기에서 긴 이름 흐림 없음, 이동마다 측정, 짧은 이름 흐림", "required": true, "verification": ["57fde98d69d04f3eb45e1bf98008c481"]},
    {"id": "frontend-full", "success": "frontend 전체 vitest(npm test -- --run) 통과", "failure": "다른 화면 회귀", "required": true, "verification": ["ffb4e13444b749ff97309466b2480dfb"]},
    {"id": "build-lint", "success": "frontend npm run build·npm run lint:architecture 종료 0, python tools/check_code_map.py 문서에 없는 것 0, python tools/gen_inventory.py --check 통과", "failure": "타입·경계 오류·코드 지도·생성 목록 낡음", "required": true, "verification": ["b71510318e814f099376cbafe9d9030f"]}
  ],
  "decisions": [
    {"choice": "이름 바꾸기 후보(33779012)는 PASS 대로 먼저 통합하고 남은 낮음은 작은 후속으로", "why": "Import/Export 가 그 위에 올라가야 하고, 낮음 4건은 쓰기·실행에 영향 없는 화면 판정이라 후보를 다시 돌릴 이유가 약함 — 배포 전엔 고친다", "alternative": "후보를 고쳐 13조건 재수령·재리뷰 뒤 통합", "revisit": "—"},
    {"choice": "넘침 측정은 계산된 글꼴의 글자 폭으로(레이아웃 없이)", "why": "숨은 상태에서도 맞고 강제 레이아웃이 없음", "alternative": "IntersectionObserver 로 보일 때 다시 재기 — 화면 이동 중 콜백이 돌아 제외", "revisit": "글꼴 늦게 로드로 폭이 다르게 나오는 보고가 오면"}
  ],
  "evidence": {"target": {"kind": "revision", "revision": "acf95387befb10711a0fa4a850fb7f93d2db1f05"}}
}
```

## 리뷰 판정

리뷰 = 총괄 Claude `4f99e4b4`(설계 기록만, 구현 안 함 — 가벼운 일 리뷰 1번, diff 직접 읽음). **PASS, 지적 0**.
- 1: 누름 기록을 viewport `onPointerDownCapture` 로 옮겨 전파를 막는 점 단추 누름도 기록을 비움(편집칸 pointerdown 도 이름이 아니라 비움) · 2: `selected.size > 1 && selected.has(nameId)` · 3: 보이는 이름과 같으면 먼저 끝(잘못된 원문 label 노드에서 기본 이름 그대로 확정도 쓰기 0) → 그 다음 자기 기본 이름 정규화.
- 4: 내장 Chromium 156 실측(실제 `base.css`·`scene.css`) — 계산된 글꼴 `11px / 16px Inter, "Segoe UI", …` 이 canvas 에 그대로 먹고 글자 폭이 화면 측정과 같음(165 vs 165·86.3 vs 86·24.4 vs 24), 숨은 상태는 화면 측정 0 인데 새 방식 165 로 맞음. 글꼴이 이름 뒤에 늦게 로드되면 다시 재지 않음(낮은 한계, 기록).

## 통합 검증

- 후보 `acf95387`(부모 = dev `e4ff4ee0`, 5파일) — dev 작업 트리에 꺼내 지문 `1cc2495b…` 확인 뒤 guard 시험 기록 6: n2-press·n2-multi·n2-measure `comfyInsideView.test.tsx` 172 · n2-same `canvasComfyCommands.test.tsx` 106 · frontend-full 612파일 9207 통과/11 skipped/실패 0 · build-lint 0.
- 이어서 같은 날 Jay 정정으로 밖 점 옆 이름 자체를 뺌 → 4(넘침 측정)는 [정정](Comfy안쪽보기_RefText이름_정정_밖이름뺌_2026-11-30.md)에서 함께 사라짐.
