---
status: active
updated: 2026-12-30
---

# KT 결과를 Text 에 잇기 · KT 480p 자동 draft (2026-12-30)

owner: Claude(세션 523d5967) · reviewer: Codex(읽기 전용) · status: 완료

## 요청
- Jay "kt노드는 text 노드 인풋에 연결이 안되는거 같다" · "씨댄스 2.5 480p로하면 자동 draft가 되는데 kt에서는 따로 설정을 해줘야" · "모두 고치자"

## 설계
- 결과가 있는 KT 카드를 Text 에 이을 수 있고, New 처럼 `@image1`·`@video1` 번호를 받는다. 캔버스를 불러올 때 이 선을 지우지 않는다. 카드(TextCard)와 GPU 판(`boardCanvasDraw`)이 같은 번호를 쓴다.
- KT 카드의 최종 해상도가 480p 이면 Seedance 2.5 의 "생성 단계"가 저절로 draft 가 된다. 다른 해상도면 normal 이다. 카드에서 normal 을 고르면 480p 에서도 normal 로 남는다. 카드에 draft 가 남은 채 다른 해상도로 바꾸면 막지 않고 normal 로 보낸다.

## 알아 둘 것
- 옛 판의 앱은 KT→Text 선이 있는 씬 파일을 열면 그 선만 버린다(다른 것은 그대로).
- 이미 만들어 둔 Seedance 2.5 480p KT 카드도 다음 생성부터 draft 로 나간다. 지문이 달라져 앞의 normal 요청과 다른 요청으로 센다.

## 리뷰 (Codex gpt-6.2-sol, 읽기 전용)
- 1차 CHANGES(중간): 왼쪽 KT 결과가 이어진 Text 가 `c` 자동 연결에서 오른쪽 KT 로 안 이어짐 → 반영.
- 2차 CHANGES(중간): 그 고침이 `New → 왼쪽 KT` 자동 연결을 빠뜨림 → 예전 순서를 지키고 재료만 한 번 더 살피게 바꿈, 반례를 시험에 넣음.
- 3차 PASS. Codex 는 시험을 직접 돌리지 않았다(시험은 Claude 가 돌림).

## 미확인
- 실제 KT 에서 draft 로 생성되는지와 비용 차이. 5173 화면 확인은 Jay.

## 하지 않는 것
- 허브(백엔드)·DB 는 바꾸지 않는다. 실제 KT 생성은 하지 않는다.

```vibe-intent
{
  "schema": 1,
  "id": "kt-text-link-auto-draft-2026-12-30",
  "root": "D:/ClaudeCode/MV-hub-S-dev",
  "owner": {
    "host": "claude",
    "session": "523d5967-5421-4e76-922a-f724b9ac5bd6"
  },
  "risk": {
    "level": "minor",
    "reason": "프런트의 연결 허용과 이미 있는 옵션의 기본값만 바꿈 — 서버·DB 변경 없음, 커밋 되돌리기로 복구"
  },
  "goal": "KT 결과를 Text 에 이어 번호로 쓰고, KT 의 Seedance 2.5 480p 가 저절로 draft 로 나가게 한다",
  "touched_paths": [
    "frontend/src/lib/sceneEdges.ts",
    "frontend/src/lib/scenes.ts",
    "frontend/src/lib/textNodeRefs.ts",
    "frontend/src/lib/boardCanvasDraw.ts",
    "frontend/src/lib/sceneKt.ts",
    "frontend/src/lib/sceneAutoConnect.ts",
    "frontend/src/components/scene/cards/KtCard.tsx",
    "frontend/tests/sceneKt.test.tsx",
    "frontend/tests/sceneKtResult.test.tsx",
    "frontend/tests/sceneKtModels.test.tsx",
    "frontend/tests/sceneKtImage.test.tsx",
    "frontend/tests/boardCanvasDraw.test.ts"
  ],
  "criteria": [
    {
      "id": "link",
      "success": "결과가 있는 KT 카드를 Text 에 이으면 New 와 같은 번호를 받고, 씬을 내보냈다 불러와도 선이 남으며, 그 Text 를 KT 카드에 이어도 막히지 않는다. 결과가 없으면 잇지 못한다",
      "failure": "연결이 막히거나 불러올 때 선이 사라지거나 카드와 GPU 판의 번호가 다르다",
      "required": true,
      "verification": ["4cfe58ee58804b819c17dc1979abd34b"]
    },
    {
      "id": "draft",
      "success": "Seedance 2.5 의 최종 해상도가 480p 면 draft, 아니면 normal 이고, 카드에서 고른 normal 은 남는다. 다른 모델은 그대로다",
      "failure": "480p 인데 normal 로 나가거나 다른 해상도에서 draft 가 남아 막힌다",
      "required": true,
      "verification": ["50253ba9265043828d6e519f8a2efeea"]
    },
    {
      "id": "suite",
      "success": "프런트 빌드(타입 검사)와 lint:architecture 통과",
      "failure": "실패",
      "required": true,
      "verification": ["c2b10589ccc341638d944ecee295953c", "face5c092b59492aae299bc813cbb274"]
    }
  ],
  "decisions": [
    {
      "choice": "자동 draft 는 저장하지 않고 해상도에서 매번 계산한다",
      "why": "저장하면 해상도를 바꿀 때마다 옛 값이 남아 막힌다",
      "alternative": "해상도를 고를 때 카드에 draft 를 적는다",
      "revisit": "KT 가 다른 해상도의 draft 를 받으면"
    }
  ],
  "evidence": {
    "target": {
      "kind": "worktree"
    }
  }
}
```
