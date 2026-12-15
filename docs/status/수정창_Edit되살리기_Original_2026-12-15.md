---
status: active
updated: 2026-12-15
---

# 수정 창 — Edit 로 되살리기 · 카드 누르면 그 판 고치기 · Original 따로 (2026-12-15)

owner: Claude(세션 46356923) · reviewer: 화면 부분 = 없음(빠른 수정 방식), 상자 위치 저장(서버) = Codex 설계 확정 중 · status: 구현 중 · touched_paths: 아래 vibe-intent

## 요청
- Jay(수정 창 기록 칸): "edit ref를 누르면 선택된거랑 글씨등이 되살아나게 하자. 지금은 프롬프트가 안나온다. 제너레이션 바로 누르면 또 수정이 되게끔 나오면 좋다. … v2나 v3화면에서는 수정이 안되나? v1이 오리지널이면 오리지널 표시는 따로 만들어서 관리하는게 좋지않나?"
- 시안 editref v1 → Jay: "이미지1정보(상자 옆 영역 글)도 있어야한다. 글부분을 더블클릭하면 수정할수도 있어야한다. edit ref는 Edit로 이름 변경. 오리지널은 오리지널만 표시되고 v1은 수정버전부터 … 이미지2번(보는 중·고치기·돌아가기) 없어도 될꺼같다. 이미지3번 editing 필요한가?" → 시안 v2 → "고칠때 다시 이미지처럼(처음 그릴 때의 판) 나오면될꺼같은데" → 시안 v3 → **"이대로 만들기"**.

## 정한 것(시안 v3)
1. 이름표: 첫 판(부모 없음) = **Original**, 수정본부터 v1·v2. 이름표 누름 = 비교용 고르기(지금 규칙).
2. 카드 아래 오른쪽 단추 **Edit**(옛 Edit Ref): 그 판을 만든 수정이 원래 고친 판 위에 돌아온다 — 영역 지시·아래 글·모델. 보낸 그림만 크게 보던 창은 없앤다.
   - 지금까지의 수정은 상자 위치가 저장돼 있지 않다 → 영역 지시를 '상자 없음' 칩으로 두고 보낸 그림을 흐리게 깐다. 상자를 그리면 번호대로 지시가 붙는다. **[그때 그대로 다시 보내기]** = 같은 그림·글·모델로 한 번 더.
   - 상자 위치·획까지 저장(서버 새 칸)은 Codex 설계 합의 뒤 따로(이 기록의 2단계).
3. 카드 누름 = 그 판을 바로 고친다(창이 그 판으로 다시 열린다). '보는 중'·'고치기'·'돌아가기' 덮개(12-15 d1726b8ee)와 **Editing** 표시는 없앤다 — 라임 테두리 + 창 위 'vN 고치는 중'.
4. 그린 것·글이 있을 때 다른 판을 열거나 Edit 를 누르면 먼저 묻는다.
5. 영역 글(상자 옆·아래 칩)을 더블클릭 = 처음 그릴 때의 판이 지금 글이 채워진 채로 다시 열린다 → 바꾸면 그 지시가 바뀐다.

## 결과 — 1단계 화면 (12-15)
- `EditHistoryPanel.tsx`: 이름표 `versionLabels`(부모 없음 = Original, 수정본 = v1·v2), 카드 = `onOpen`(그 판 고치기, `vN 고치기`), Edit = `onRestore(그 판, 고친 판)`(`vN 수정 되살리기`), `onCurrentLabel`. Editing 표시·보낸 그림 창(EditReferences) 삭제.
- `PartialEditHost.tsx`: `onOpenVersion` 으로 창을 그 판으로 다시 연다(`key` 로 새로 띄움, `restore` 전달).
- `PartialEditModal.tsx`: 12-15 '보는 중' 덮개 삭제. Edit 되살리기 = `parseEditPrompt` 로 영역 지시 → '상자 없음' 칩(`.pe-pending`), 아래 글·모델, 보낸 그림 흐린 깔개(`.pe-underlay`), 상자를 그리면 같은 번호에 붙음, 상자 없는 지시가 남으면 Generate 막음. [그때 그대로 다시 보내기](`.pe-resend`) = 되살린 판의 글·모델·옵션·보낸 그림 그대로(다시 굽지 않음). 그린 것·글이 있으면 HostConfirm 로 묻기. 창 위 'vN 고치는 중'.
- `RegionEditor.tsx`: 칩 더블클릭 → `edit(op)`, `RegionEditor initial` 로 그 글·꼴로 다시 열고 바꾸면 그 지시를 갈아 끼움. `editPromptNotes.ts`: `parseEditPrompt`.
- 시험: 10파일(53dfed33) — 새 시험 이름표·카드 열기·Edit 넘김, 판 바꾸기 묻기·'v1 고치는 중', Edit 되살리기·상자 그리면 붙음·Generate 막음, 더블클릭 판·바꾸기, 그때 그대로 다시 보내기 본문, 글 풀기. 빌드(66fe9357) · 경계(a9c20739). 5173 은 Jay 확인 전.

## 2단계 — 상자 위치·획 저장(서버) — Codex 설계 확정(조건부 승인)
- 요청: `scratchpad/edit_state_design.md` · 답: `edit_state_design_reply.md` · Codex `gpt-6.3-astra` 읽기 전용 · 세션 `01a2773b-b2d6-7242-b55c-63d18dc2bdde`.
- 확정: 새 표 `edit_state(gen_id PK FK→generation ON DELETE CASCADE, state, created_at)`, 같은 트랜잭션 저장, 로컬 전용(공유 번들·동기화·프록시·CLI 에 싣지 않음), 256KiB·수량 상한(잘라 저장하지 않고 422), 기록 칸엔 `has_edit_state` 만·Edit 때 `GET /api/generations/{id}/edit-state`, 재시도 계약엔 상태 SHA-256, 휴지통 보관·복원에 포함, 옛 허브 = `/auth/config` `edit_state_v1` 표식(옛 백엔드는 모르는 칸을 조용히 버린다 — Codex 실측), 영상 sheets·frameTime·추출 번호·추가 참조 순서까지.
- 상태: 미착수(1단계 커밋 뒤 Codex 작업실 구현 예정).

```vibe-intent
{
  "schema": 1,
  "id": "edit-restore-original-label-2026-12-15",
  "root": "D:/ClaudeCode/MV-hub-S-dev",
  "owner": {"host": "claude", "session": "46356923-b93c-41d7-8cae-e4f4ac5ae43a"},
  "risk": {"level": "minor", "reason": "수정 창 화면만(1단계). 제출 본문은 [그때 그대로 다시 보내기]가 옛 요청 그대로를 다시 보내는 것 하나 — 같은 엔드포인트·같은 칸. 서버·DB 는 2단계에서 따로"},
  "goal": "기록 칸 Edit 로 그 수정을 되살리고, 카드 누름 = 그 판 고치기, 첫 판은 Original, 영역 글 더블클릭으로 다시 고친다",
  "touched_paths": [
    "frontend/src/components/edit/EditHistoryPanel.tsx",
    "frontend/src/components/edit/PartialEditModal.tsx",
    "frontend/src/components/edit/PartialEditHost.tsx",
    "frontend/src/components/edit/RegionEditor.tsx",
    "frontend/src/components/edit/editPromptNotes.ts",
    "frontend/src/styles/partial-edit.css",
    "frontend/tests/editHistoryPanel.test.tsx",
    "frontend/tests/partialEditCanvas.test.tsx",
    "frontend/tests/editPromptNotes.test.ts"
  ],
  "criteria": [
    {"id": "front-tests", "success": "기록 칸·수정 창 시험 통과(Original·v 번호, Edit 되살리기·상자 없음 칩·상자 그리면 붙음·그때 그대로 다시 보내기 본문, 카드 누름 = 그 판으로 다시 열림·묻기, 더블클릭 = 판 다시 열림·바꾸기, 글 풀기)", "failure": "실패", "required": true, "verification": ["53dfed334858424e94363e31200a4c67"]},
    {"id": "build", "success": "프런트 빌드(타입 검사 포함)·경계 검사 통과", "failure": "빌드·경계 실패", "required": true, "verification": ["66fe935702894ad98d27ba62088eb95f", "a9c2073992d443dcbce7223e57ef1e43"]}
  ],
  "decisions": [
    {"choice": "옛 수정은 글을 풀어 영역 지시만 되살리고 상자 위치는 그리게 한다", "why": "상자 위치가 저장돼 있지 않다(DB 확인). 보낸 그림에서 상자를 찾아내는 것은 어긋나기 쉽다", "alternative": "보낸 그림에서 빨간 상자 검출", "revisit": "2단계 저장이 들어간 뒤에는 새 수정에만 해당"},
    {"choice": "판 바꾸기는 호스트가 창을 그 판으로 다시 연다", "why": "원본 받기·프레임·견적이 모두 판에 묶여 있어 다시 여는 것이 가장 작고 안전하다", "alternative": "창 안에서 원본만 갈아 끼우기", "revisit": "다시 열기가 눈에 띄게 느리면"}
  ],
  "evidence": {"target": {"kind": "worktree"}}
}
```
