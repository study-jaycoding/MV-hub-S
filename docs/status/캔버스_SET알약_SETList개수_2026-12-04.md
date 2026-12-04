---
status: active
updated: 2026-12-04
---

# 캔버스 SET 머리띠 어셋 알약 · SET List 입력 숫자 (가벼운 일, 2026-12-04)

owner: Claude(세션 eb7bd450, 구현) · reviewer: 묶음 리뷰 때(Jay 규칙) · status: **완료(묶음 리뷰 대기)** · 작업 위치 = dev 폴더 직접

## 요청 (Jay 12-04)
- "여기서도 숫자가 표시되어야하고 이미지에 있는 어셋 표시가 set옆에 알약으로 표시되고 개수는 숫자만" → 시안(세션 공유 노트 `캔버스_SET알약_SETList개수_시안_2026-12-04.png`) → **"추천대로"** → **"구현해"**.
- 확정: ① SET 노드 몸통의 'ASSET · 파일 N개' 줄을 지우고 머리띠 SET 글자 옆에 **어두운 알약 + 초록 'ASSET' + 흰 숫자**(시안 A). 파일 수를 못 읽으면 숫자 없이 'ASSET' 만(설명 = 파일 수 확인 불가). 라이브러리 SET 은 알약 없음.
- ② SET 을 받은 List 에도 입력 숫자(시안 가) — **어셋 SET 초록 · 라이브러리 SET 금색 · 폴더 없는 태그만 SET 회색**. 자리·보이는 때는 입력 개수 표시([캔버스_입력개수표시_2026-12-04.md](캔버스_입력개수표시_2026-12-04.md)) 규칙 그대로(오른쪽 위·회색 /·올림·고름 때만·합 2 이상·멀리 볼 때 숨김).

## 근거 (12-04 코드 확인)
- SET 줄: `SetCard.tsx` 편집·읽기 형태 두 곳의 `scene-setnode-asset` div. GPU 판은 `boardCanvasDraw.ts` `drawSet` 이 같은 글을 따로 그린다.
- List: `ListCard.tsx` `inputKinds` 가 SET List 를 일부러 빈 목록으로 둔다(주석 "SET·혼합·빈 리스트는 안 셈"). SET 종류는 `sceneSet.ts` `normalizeFolder`(어셋 = `kind: "asset"`, 라이브러리 = 그 밖의 폴더, 폴더 없음 = 태그만).
- 옛 글을 보는 시험: `setCardAssetFolder.test.tsx`(DOM)·`boardCanvasDraw.test.ts`(GPU 그림).

## 바꾸는 것
- `SetCard.tsx`: 머리띠에 어셋 알약, 몸통 줄 삭제(두 형태).
- `boardCanvasDraw.ts`: GPU 판 SET 도 같은 알약, 몸통 줄 삭제.
- `sceneMedia.ts`: 입력 개수 종류에 asset·library·tagset 더함(순서 = 이미지 → 영상 → 오디오 → 텍스트 → 어셋 → 라이브러리 → 태그만).
- `ListCard.tsx`: SET List 의 종류 목록 · 읽어 주는 말.
- `scene.css`: 알약 모양(`.scene-setnode-asset` 다시 씀)·머리띠 가로 배치·숫자 색 셋.
- 시험: 옛 글 확인 두 곳을 새 알약으로 · `sceneMedia.test.ts` 새 종류 순서 한 줄.

```vibe-intent
{
  "schema": 1,
  "id": "canvas-set-asset-pill-setlist-count-2026-12-04",
  "root": "D:/ClaudeCode/MV-hub-S-dev",
  "owner": {"host": "claude", "session": "eb7bd450-1582-422e-8475-96ac6c058333"},
  "risk": {"level": "minor", "reason": "캔버스 SET 노드 머리띠에 보이기만 하는 알약, SET List 에 보이기만 하는 숫자(DOM·CSS·GPU 그림). 저장·생성·서버·복사 변경 없음. 커밋 되돌리기로 복구"},
  "goal": "SET 노드의 'ASSET · 파일 N개' 줄을 머리띠 SET 옆 알약(숫자만)으로 옮기고, SET 을 받은 List 에도 입력 숫자(어셋 초록·라이브러리 금색·태그만 회색)를 보인다 — Jay 12-04 시안 A·가",
  "touched_paths": [
    "frontend/src/components/scene/cards/SetCard.tsx",
    "frontend/src/components/scene/cards/ListCard.tsx",
    "frontend/src/lib/sceneMedia.ts",
    "frontend/src/lib/sceneMedia.test.ts",
    "frontend/src/lib/boardCanvasDraw.ts",
    "frontend/src/styles/scene.css",
    "frontend/tests/setCardAssetFolder.test.tsx",
    "frontend/tests/boardCanvasDraw.test.ts"
  ],
  "criteria": [
    {"id": "related", "success": "sceneMedia(새 종류 순서)·setCardAssetFolder(알약 숫자·확인 불가 = ASSET 만·몸통 줄 없음)·boardCanvasDraw(GPU 알약)와 SET·List 카드를 보는 기존 시험 통과", "failure": "알약·숫자가 어긋나거나 기존 SET·List 시험이 깨짐", "required": true, "verification": ["9f5f08927c774ff399a46d25e8ed3445"]},
    {"id": "build-lint", "success": "frontend build·lint:architecture 0", "failure": "빌드·경계 실패", "required": true, "verification": ["a8695568a5474f50b1da57d541626d7c", "0a9c14d868a247dcac2c5883dcc7e621"]}
  ],
  "decisions": [
    {"choice": "알약 클래스는 옛 줄의 `.scene-setnode-asset` 을 다시 씀", "why": "옛 줄은 지워져 그 이름을 쓰는 곳이 없고, 같은 뜻(어셋 표시)이라 새 이름을 늘리지 않는다", "alternative": "새 클래스 `.scene-setnode-asset-pill`", "revisit": "몸통 줄을 되살릴 때"},
    {"choice": "SET 종류 판정은 ListCard 안 작은 함수(normalizeFolder 사용)", "why": "sceneSetListRows 와 같은 판정 함수를 쓰고 파일을 늘리지 않는다", "alternative": "sceneSetListRows 행에 종류 칸 추가", "revisit": "다른 곳에서도 SET 종류가 필요해질 때"},
    {"choice": "GPU 판은 SET 알약만 맞추고 List 숫자는 안 그림", "why": "입력 개수 표시 결정(GPU 판은 안 그림)과 같게. SET 몸통 줄은 GPU 판에도 있어 그대로 두면 두 판이 달라진다", "alternative": "GPU 판에도 List 숫자", "revisit": "GPU 판을 기본으로 켤 때"}
  ],
  "evidence": {"target": {"kind": "worktree"}}
}
```

## 검증
- related: 13 파일 84 passed(시험 기록 9f5f08927c774ff399a46d25e8ed3445) — `sceneMedia.test.ts`(SET 종류 순서 새 1)·`setCardAssetFolder`(읽기·편집 두 형태: 알약 'ASSET3'·숫자 b·몸통에 ASSET 없음·못 읽으면 'ASSET' 만 + 설명·라이브러리 SET 알약 없음)·`boardCanvasDraw`(GPU 알약 'ASSET'·'3', '파일' 글 없음)·setComfyCardFit(폴더 없는 SET 머리띠 = 'SET' 그대로)·gpuReadOnly·scenePortRingAlign·listExpandInPlace·renderExpandInPlace·refTypeColors·canvasNodeInnerUnify·dropHighlight·setCardPaste·sceneSet.
- build-lint: `lint:architecture` 0(a8695568a5474f50b1da57d541626d7c) · `npm run build` 0(0a9c14d868a247dcac2c5883dcc7e621). 빌드 CSS `index-Cx4DGIGZ.css` 에 알약·머리띠 가로 배치·숫자 색 셋 규칙 확인.
- 눈 확인(새 빌드 CSS + 지금 컴포넌트와 같은 마크업, 헤드리스 크롬 · 세션 공유 노트 `캔버스_SET알약_SETList개수_구현확인_2026-12-04.png`): Jay 그림 배치 = SET 옆 'ASSET 4'·List `1/1`(초록·금색) · 파일 수 못 읽음 = 'ASSET' 만 · List 안 고름 = 숫자 opacity 0 · 어셋 2 + 태그만 1 = `2/1`(초록·회색) · SET 1개 = 숫자 없음 · 멀리 볼 때 = display none. 계산된 색·투명도 값으로도 확인.
- 확인 못 한 것: Jay 5173 실제 창 · ListCard 가 SET List 에 숫자를 붙이는 한 줄은 React 렌더 시험이 없어 빌드 타입 검사와 같은 마크업 눈 확인만 · GPU 판 실제 그림(기록하는 가짜 문맥 시험만).

## 진행
- 12-04 기록·계약.
- 12-04 구현·시험·빌드·눈 확인 끝 → 코드 커밋 dev `4233afc1` → **완료(묶음 리뷰 대기)**.
