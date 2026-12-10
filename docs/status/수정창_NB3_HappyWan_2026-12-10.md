---
status: active
updated: 2026-12-10
---

# 수정 창 — 이미지 수정에 Nano Banana 3 · 영상 수정에 Happy Wan (2026-12-10)

owner: Claude(세션 46356923) · reviewer: 없음(빠른 수정 방식 — 다음 새판 후보 리뷰 때 같이) · status: 완료(dev `549b902b`) · touched_paths: 아래 vibe-intent

## 결과
- 이미지 수정 목록 = Seedream 5.0 Pro(기본) · Nano Banana Pro · 2 · 2.1 · **3** · GPT Image 2 · 2.5.
- 영상 수정 목록 = Kling 3.0 Omni Edit(기본) · Kling 4.0 · Seedance 2.5 · **Happy Wan · Edit video**(해상도 칩 480p·720p·1080p, 소리 단추, 그린 프레임 포함 이미지 50장).
- 서버 견적: Happy Wan 도 고칠 영상(작업 id)을 붙여 길이대로 견적.
- 시험 기록: 수정 창 `0d7bf1de` · 견적 `bf7f26fa` · 빌드 `dcae75f0` · integrate 통과.
- 남은 것: Jay 5173 눈 확인 · 실제 수정 생성(유료)은 안 해 봄 — 특히 Happy Wan 편집 모드에서 이미지 참조 50장 경계·원본 45초 넘는 영상은 재지 않음 · 팀 PC 는 다음 릴리스.

## 요청
- 12-10 Jay(이미지 수정 창 모델 목록 사진): "이미지 수정에서도 나노바나나3로 수정을 할수있게 하자"
- 이어서: "영상 수정도 해피완 비디오 edit모델이 있던데 그것도 넣을수있나?"

## 근거(직접 확인)
- CLI 1.2.2 `model get nano_banana_3`: resolution 1k·2k·4k… · aspect_ratio auto 포함 — 수정 창의 이미지 규칙(2k 있으면 2k · 원본에 가까운 비율) 그대로 쓴다.
- CLI 1.2.2 `model get happy_wan`: mode generate·video_edit·video_extend · 규칙 "video editing requires exactly one video and no frames" · resolution 480p·720p(기본)·1080p · generate_audio · duration 정수 · aspect_ratio auto(기본).
- 12-08 유료 시험(기억): Happy Wan Edit 는 duration 을 무시하고 원본 길이 올림으로 청구. 이미지 참조 50 은 생성 모드에서 확인(편집 모드 경계는 재지 않음).
- 수정 창 견적은 서버 `_VIDEO_EDIT_COST_MODELS` 에 든 모델만 고칠 영상을 붙인다 — 넣지 않으면 견적이 안 나와 생성이 잠긴다.

```vibe-intent
{
  "schema": 1,
  "id": "edit-modal-nb3-happywan-2026-12-10",
  "root": "D:/ClaudeCode/MV-hub-S-dev",
  "owner": {"host": "claude", "session": "46356923-b93c-41d7-8cae-e4f4ac5ae43a"},
  "risk": {"level": "minor", "reason": "수정 창 모델 목록 두 줄과 견적 모델 목록 한 줄. 서버 저장 형식·DB 변경 없음. 커밋 되돌리기로 복구"},
  "goal": "이미지 수정 창 모델 목록에 Nano Banana 3 를(기본은 Seedream 5.0 Pro 그대로), 영상 수정 창 모델 목록에 Happy Wan(mode video_edit · 비율 auto · 해상도 칩 · 소리 · 이미지 50장)을 넣고, Happy Wan 영상 수정 견적이 고칠 영상 길이로 나오게 한다",
  "touched_paths": [
    "frontend/src/components/edit/PartialEditModal.tsx",
    "frontend/tests/videoEdit.test.tsx",
    "backend/app/services/cli_bridge.py"
  ],
  "criteria": [
    {"id": "front-tests", "success": "videoEdit.test.tsx 통과(이미지 목록에 Nano Banana 3 · 영상 목록에 Happy Wan · Edit video)", "failure": "실패", "required": true, "verification": ["0d7bf1deeb0c4591afeacafab25c7006"]},
    {"id": "back-tests", "success": "test_video_edit_cost.py 통과(Happy Wan 도 고칠 영상을 견적에 붙임)", "failure": "실패", "required": true, "verification": ["bf7f26faf4a2479393a2ee5c39123f61"]},
    {"id": "build", "success": "프런트 빌드(타입 검사 포함) 통과", "failure": "빌드 실패", "required": true, "verification": ["dcae75f0007d4dbf8a3a5b79a59b7fb0"]}
  ],
  "decisions": [
    {"choice": "Nano Banana 3 는 이미지 수정 목록에서 2.1 뒤(Pro·2·2.1·3), 기본은 Seedream 5.0 Pro 유지", "why": "수정 창 기본은 원본 재현 실측으로 고른 모델이고 그룹 정책 면제 목록과 같아야 한다(코드 주석). 목록은 나노 바나나끼리 판 순서", "alternative": "NB3 를 수정 창 기본으로 — 정책 면제·재현 실측을 다시 해야 한다", "revisit": "Jay 가 수정 창 기본을 NB3 로 바꾸자고 할 때"},
    {"choice": "Happy Wan 영상 수정 = Seedance 2.5 와 같은 꼴(fixed mode video_edit·aspect auto, 해상도 칩, 길이 = 원본 2~45초, 소리), Prime 은 넣지 않음", "why": "Jay 가 Happy Wan 하나를 말했다. CLI 규칙이 영상 1개·프레임 없음으로 Seedance video_edit 와 같다", "alternative": "Prime 도 함께 — 요청 밖", "revisit": "Jay 가 Prime 도 넣자고 할 때"}
  ],
  "evidence": {"target": {"kind": "worktree"}}
}
```
