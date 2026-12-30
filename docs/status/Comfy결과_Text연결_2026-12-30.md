---
status: active
updated: 2026-12-30
---

# Comfy 생성물을 Text 에 이으면 알약 번호로 (2026-12-30)

owner: Claude(세션 523d5967) · reviewer: Codex(읽기 전용) · status: 완료

## 요청
- Jay "comfy노드와 kt노드에 생성물이 생성되었다. 이걸 레퍼런스로 바로 사용할때 이걸 text에 붙이면 new노드처럼 연결이 되고 알약형태가 되는데 … comfy노드는 지금 확인해보니 프롬프트가 들어와지고" · "모두 고치자"

## 설계
직접 이은 Comfy 를 이미 도는 "Comfy → List → New" 규칙과 같게 만든다. 저장된 결과는 카드의 참조(`card.refs`)가, 이번 실행 결과는 overlay 가 공급한다.
- **번호**: 그림·영상 결과가 저장된 Comfy 는 Text 에서 New 처럼 `@image`·`@video` 번호를 받는다. 대표가 최신 실행의 결과면 그 실행 결과 전부(출력 순서), 옛 결과를 골랐으면 그 하나. 저장이 덜 된 실행은 번호를 주지 않는다.
- **글**: 그림·영상을 낸 Comfy 는 Text 와 New 에 실제 글 출력만 준다(입력 프롬프트는 안 줌). 글만 만드는 Comfy, 아직 결과가 없는 Comfy → Text, List·Comfy·View 로 가는 글(커밋 01822139a)은 그대로다.
- **New 로 보내는 순서**: 저장된 결과는 New·레퍼런스와 같은 자리 규칙으로 참조에 들어간다. Comfy 를 다시 돌린 때는 **누른 순간의 참조 자리**에 새 결과를 넣고, 더 나온 것과 처음 나온 것은 맨 뒤에 붙인다. 그래서 글을 쓸 때 본 번호가 그대로다. 결과가 줄어 글의 번호가 다른 그림을 가리키게 되면 보내지 않고 이유를 알린다. 다른 카드가 같은 생성물을 공급하면 그 참조는 지우지 않는다.
- **다시 실행하지 않기**: New 가 기다리는 Comfy 가 모두 저장된 결과를 가졌고 자료가 도착했으면 실행 없이 바로 생성한다. 자료가 오는 중이거나 Comfy 가 실행 중·미정산·워크플로 읽는 중이면 알리고 멈춘다. 하나라도 결과가 없으면 전처럼 모두 다시 실행한다. Render 는 전처럼 늘 다시 실행한다.
- 옛 씬의 `genId` 만 있는 Comfy 도 저장 때 옛 결과를 잃지 않는다(`saveComfyOutputs`).

## 설계 검토 (Codex gpt-6.3-astra, 세션 01a2c516-40ae-7ce1-97cc-57764d25b92a)
- 1차 CHANGES(높음 9·중간 3): 결과가 있는 Comfy 만 골라 재사용하던 방식을 버리고 "모두 재사용 아니면 모두 실행"으로 줄여 대부분 해소.
- 2차 CHANGES 6건 모두 반영: 처음 실행·개수 변화의 번호 밀림(누른 순간의 자리 + 줄면 막기), 같은 생성물을 가진 다른 카드 보존, 옛 `genId` 저장, 다른 창·미정산 실행 확인, List 가 실제로 주는 결과로 재사용 판단.
- 검토가 말한 위치 이동·트레이 수동 정렬 뒤의 번호 차이는 New·레퍼런스에도 있던 규칙이라 고치지 않는다.

## 코드 리뷰 (Codex gpt-6.3-astra, 읽기 전용, 세션 01a2c532-238b-76f1-abcb-1780dbd13aca)
다섯 번 왕복 끝에 PASS. 설계 검토와 다른 세션이고 코드는 Claude 가 썼다.
- 고친 것: Comfy 가 낀 중복 생성물의 번호, 파일 없는 결과, 카드에서 뺀 결과, 실행 중 다른 공급 카드·Render 공급자가 바뀐 것 알아채기, 레퍼런스 카드·손으로 넣은 같은 그림이 있을 때 자동 저장이 실행을 취소하던 것, Render 를 거친 새 결과가 빠지던 것, 결과 없는 Comfy 의 겹친 실행, 정산 안 된 기록이 이 PC 것인지 실제 원본으로 확인, 그 확인을 기다린 뒤에는 하단 입력창이 아니라 카드 내용으로 제출.
- 고치지 않은 것과 이유:
  - 아래쪽 카드를 먼저 잇고 위쪽 카드를 나중에 이으면 Text 번호(자리 순)와 New 순서(이은 순)가 다르다. 생성물 카드끼리도 같은 기존 규칙(`reconcileRefs`)이라 따로 정한다.
  - 생성물 카드끼리 같은 생성물이 겹치면 Text 는 각각 번호를 준다. KT 가 그 번호로 원본을 찾는 기존 계약이다.
  - 결과 없는 Comfy 가 섞여 다시 실행할 때 다른 PC 의 미판정 기록은 막지 않는다(`canvasComfyRecovery` 기존 계약).

## 확인
- 프런트 전체 시험은 작업자 24개 기본값이면 이 PC 에서 관계없는 시험이 5초 제한을 넘긴다(회차마다 다른 파일, 단독 실행은 통과). 기록은 `--maxWorkers=10` 으로 남겼다.
- 미확인: 실제 Comfy 실행과 유료 생성, 5173 화면.

## 하지 않는 것
- 화면 모양·DB·서버 변경, 결과 있는 Comfy 와 없는 Comfy 를 나눠 실행하기, Comfy 가 이어진 Text 를 KT 에 쓰기(전처럼 막힘).

```vibe-intent
{
  "schema": 1,
  "id": "comfy-result-to-text-2026-12-30",
  "root": "D:/ClaudeCode/MV-hub-S-dev",
  "owner": {
    "host": "claude",
    "session": "523d5967-5421-4e76-922a-f724b9ac5bd6"
  },
  "risk": {
    "level": "minor",
    "reason": "화면 코드만 바꾸고 서버·DB·저장 형식은 그대로라 커밋을 되돌리면 복구된다"
  },
  "goal": "Comfy 의 그림·영상 결과를 Text 에서 번호로 쓰고, 그 번호대로 New 에 보내며, 이미 나온 결과가 있으면 다시 실행하지 않는다",
  "touched_paths": [
    "frontend/src/lib/sceneEdges.ts",
    "frontend/src/lib/textNodeRefs.ts",
    "frontend/src/lib/boardCanvasDraw.ts",
    "frontend/src/lib/sceneGenerationInputs.ts",
    "frontend/src/lib/useSceneComfyExecution.ts",
    "frontend/src/lib/useSceneGenerationSubmission.ts",
    "frontend/src/lib/i18n.ts",
    "frontend/src/features/canvas/references.ts",
    "frontend/src/features/canvas/comfyCommands.ts",
    "frontend/src/components/scene/cards/TextCard.tsx",
    "frontend/src/components/scene/cards/GenerationCard.tsx",
    "frontend/tests/sceneEdges.test.ts",
    "frontend/tests/sceneGenerationInputs.test.ts",
    "frontend/tests/canvasComfyCommands.test.tsx",
    "frontend/tests/sceneComfyResults.test.tsx"
  ],
  "criteria": [
    {
      "id": "text",
      "success": "그림·영상 결과가 저장된 Comfy 를 Text 에 이으면 DOM·GPU 두 화면에서 같은 번호가 붙고 입력 프롬프트가 글로 들어오지 않는다. 글만 만드는 Comfy 와 List 로 가는 입력 프롬프트는 전과 같다",
      "failure": "프롬프트가 글로 들어오거나 두 화면의 번호가 다르거나 List 의 빈 글 문제가 다시 난다",
      "required": true,
      "verification": [
        "e2398c15b85d43c9a64854bc27d621b4"
      ]
    },
    {
      "id": "send",
      "success": "저장된 결과를 쓰는 생성은 Comfy 호출 0회이고 New 의 참조 순서가 Text 번호와 같다. 다시 돌린 생성은 누른 순간의 자리에 새 결과가 들어가고, 더 나온 것은 뒤에 붙으며, 줄어서 번호가 어긋나면 보내지 않는다. 자료 조회 중·실행 중이면 실행도 제출도 하지 않는다. 정상 자동저장은 실행을 취소하지 않는다. Comfy 입력 프롬프트가 New 의 글에 섞이지 않는다",
      "failure": "다른 그림이 번호에 들어가 나가거나 이미 나온 결과가 있는데 다시 실행하거나 정상 실행이 취소된다",
      "required": true,
      "verification": [
        "b43965f5bc4348d59067f4e77d0cec92"
      ]
    },
    {
      "id": "suite",
      "success": "프런트 전체 시험, 빌드(타입 검사), lint:architecture 통과",
      "failure": "실패",
      "required": true,
      "verification": [
        "99c135d0a0204585b91d49921de52227",
        "30562aa996364e0fa200ee7454b1f8e8",
        "4ac1d9eef25748bbb90379d1527c2799"
      ]
    }
  ],
  "decisions": [
    {
      "choice": "모두 재사용하거나 모두 다시 실행한다",
      "why": "일부만 재사용하면 실행 중 변경 감지와 옛 결과 차단 규칙이 함께 바뀌어 잘못된 그림이 유료로 나갈 길이 생긴다",
      "alternative": "결과 있는 Comfy 만 빼고 실행한다",
      "revisit": "섞인 구성에서 다시 도는 시간이 불편하다고 하면"
    }
  ],
  "evidence": {
    "target": {
      "kind": "worktree"
    }
  }
}
```
