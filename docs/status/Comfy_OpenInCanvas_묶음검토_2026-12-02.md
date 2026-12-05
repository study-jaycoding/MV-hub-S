---
status: active
updated: 2026-12-02
---

# Comfy [Open in canvas] 세 작업 묶음 검토 (2026-12-02)

owner: Claude(세션 862dae7f, 구현·반영) · reviewer: Codex 읽기 전용(세션 `01a234da-e917-70b0-b22e-c6993300fd67`, gpt-6-astra·high·read-only 로그 확인) · status: **완료** — Codex 1차 CHANGES → 반영 → 같은 세션 재확인 **PASS**(지적 1·2 해결, 새 지적 없음) · 작업 위치 = dev 폴더 직접

## 대상
Jay "검토해"(12-02) — 오늘 이 세션의 세 작업을 dev 규칙대로 한꺼번에 검토(전체 시험 1번 · Codex 리뷰 1번 · 실측 1번).
- `61b33f8e` 영어 단추·안쪽 바로([기록](Comfy정보칸_영어단추_캔버스안쪽바로_2026-12-02.md))
- `150cf19f` 탭 닫으면 보던 캔버스로([기록](Comfy_OpenInCanvas_닫으면_보던캔버스로_2026-12-02.md))
- `7c8390ec` U 로 나오면 카드 가운데([기록](Comfy_OpenInCanvas_나오면_카드가운데_2026-12-02.md))

## 결과
- 프런트 전체 시험(반영 전): 631 파일 · 9960 passed · 11 skipped · exit 0.
- 실측(반영 전, 격리 서버 `tools/browser_measure/servers.py` + 헤드리스 크롬, 배포 빌드 `frontend/dist`): 단추 = View workflow·Open in canvas · Open in canvas → 안쪽 바로(노드 7, 경로에 Comfy) · 새 탭 활성 · U → 카드 가운데 어긋남 dx 0·dy 0(프롬프트 위 영역)·다 보임 · 탭 닫기 → 열 때 보던 캔버스(맨 앞 아님) · 생성 요청 0 · 막은 요청 = Comfy 노드 조회·사용 내역 새로 고침(사본 설정의 실제 키로 바깥에 안 나가게). 콘솔 오류 63·HTTP 401/404/502 는 격리 환경 몫인지 아래에서 가름.
- Codex 리뷰: **CHANGES** — 지적 2.

## 지적과 판정
| # | 심각도 | 내용 | 판정 |
|---|---|---|---|
| 1 | 높음 | `SceneBoard.tsx` — 개발 화면(StrictMode)에서 보드를 새로 띄우면 effect 가 두 번 돌고, 두 번째 `takeComfyInside` 가 null 이라 `centerOnExitRef` 를 지운다 → 5173 에선 U 로 나와도 왼쪽 위 그대로. 배포 빌드 실측은 StrictMode 가 아니라 못 잡음 | 반영 — 기억을 `{sceneId, cardId}` 로, 요청이 없을 때는 씬이 바뀐 경우만 지움 · 시험을 `<StrictMode>` 로 감싸 고치기 전 (100,90) 실패 → 고친 뒤 (500,400)·배율 1 |
| 2 | 중간 | `scenePageApp.test.tsx` — 가져온 뒤 다시 띄우는 우회가 '화면 상태는 안 바뀌고 저장된 id 만 바뀌는' 결함을 가릴 수 있다 | 반영 — 우회 없앰, 같은 마운트에서 `activeSceneId`·`activeScene.id` 확인 뒤 닫기. 무갱신 원인 = 시험 준비로 쓴 저장이 정착하기 전에 가져온 것(`settleSceneStoreForTest()` 한 번이면 정상, 형제 부품 실험으로 같은 마운트 전환·닫기 확인). `closeReturnTo.set` 을 잠깐 끄면 'root'(맨 앞)로 실패하는 것도 확인 |

## 반영 뒤 검증
- 시험 기록: related `f8775270`(12 파일 463 passed) · build-lint `a65a2a4a`(build)·`7724bcb1`(lint:architecture) · frontend-full `50da4b70`(631 파일 9960 passed·11 skipped) — 모두 exit 0.
- 실측 2차(고친 빌드): 1차와 같음 — 안쪽 바로·노드 7·U 뒤 dx 0·dy 0·탭 닫으면 보던 캔버스·생성 요청 0. 콘솔 오류 43 = 전부 자원 불러오기 실패(격리 사본에 그림 없음 404 · CLI 없는 모델 목록 502), 제 변경 경로 아님.
- 확인 못 함: 개발 서버(5173, StrictMode) 실제 화면 — StrictMode 시험으로 대신 지킴, Jay 확인 몫.

```vibe-intent
{
  "schema": 1,
  "id": "comfy-open-in-canvas-batch-review-2026-12-02",
  "root": "D:/ClaudeCode/MV-hub-S-dev",
  "owner": {"host": "claude", "session": "862dae7f-5b76-4605-91f8-ef31367174bf"},
  "risk": {"level": "minor", "reason": "Open in canvas 세 작업의 리뷰 반영 — 나오면 가운데 기억을 StrictMode 재실행에 지키기, 시험 보강. 저장·서버 변경 없음, 커밋 되돌리기로 복구"},
  "goal": "Codex 묶음 리뷰 지적 1(StrictMode 에서 나오면 가운데가 안 됨)·2(가져오기 시험이 같은 마운트 전환을 안 봄)를 고치고 시험으로 지킨다. (Jay 12-02 '검토해')",
  "touched_paths": [
    "frontend/src/components/scene/SceneBoard.tsx",
    "frontend/src/lib/useSceneCoordination.ts",
    "frontend/tests/comfyCardIdleMini.test.tsx",
    "frontend/tests/scenePageApp.test.tsx"
  ],
  "criteria": [
    {"id": "related", "success": "StrictMode 로 보드를 새로 띄워도 Open in canvas 카드에서 U 로 나오면 가운데·평소 나오기는 그대로 · 가져오기 뒤 같은 마운트에서 새 탭이 활성이고 닫으면 보던 캔버스로 · 기존 Comfy·캔버스 목록·탭 시험 그대로", "failure": "개발 화면에서 왼쪽 위 그대로·전환 결함을 시험이 못 잡음·회귀", "required": true, "verification": ["f877527019944814aac245e88815ec6f"]},
    {"id": "build-lint", "success": "frontend build·lint:architecture 0", "failure": "타입·경계 오류", "required": true, "verification": ["a65a2a4ab23c4227ae1809a11066d18f", "7724bcb199a94d15a1e19b7bf2d46579"]},
    {"id": "frontend-full", "success": "frontend 전체 vitest 통과", "failure": "다른 화면 회귀", "required": true, "verification": ["50da4b70199b4ff8ab595495bbb7b5c1"]}
  ],
  "decisions": [],
  "evidence": {"target": {"kind": "worktree"}}
}
```
