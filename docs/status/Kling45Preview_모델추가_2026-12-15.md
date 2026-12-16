---
status: active
updated: 2026-12-15
---

# Kling 4.5 Preview 영상 모델 추가 (2026-12-15)

owner: Claude(세션 278661e3) · reviewer: 없음(Jay 지시 때 묶음 리뷰 — 빠른 수정 규칙) · status: 검증 중(시험·빌드 통과, Jay 5173 눈 확인 남음)

## 요청
- 12-15 Jay "힉스필드 kling 4.5 preview가 나왔는데 그거 우리꺼에 넣을수있게 준비해서 넣자."

## 확인한 사실(직접, 무료 조회만 — 생성 0)
- CLI 판 = 1.2.2(핀 `hf_cli_version.txt` 와 같음). 카탈로그(`model list`)에 `kling_4_5_preview` "Kling 4.5 Preview"(video)가 이미 있다 → **CLI 판 올릴 필요 없음.**
- `higgsfield model get kling_4_5_preview`: aspect_ratio[21:9,16:9,4:3,1:1,3:4,9:16,auto](기본 16:9) · batch_size[1] · draft(기본 false) · draft_job_id · draft_upscale_model[kling_4_5_preview](기본 null) · duration(정수, 기본 10) · end_image · prompt(선택) · prompt_mode[director,precision](기본 **null**) · resolution[480p,1080p](기본 1080p) · start_image. 규칙(rules) 없음. **참조 칸(image/video/audio_references)·소리(generate_audio)·mode 없음.**
- 힉스필드 모델 설명(models_explore get): "480p drafts and 1080p finalization" · duration 3~45 · 미디어 = 이미지 역할 start_image·end_image 뿐 · prompt_mode 설명 없음.
- 무료 견적 `generate cost`(생성 안 함, 512×512 PNG 두 장):
  - 길이: 1·2 거부("greater than or equal to 3") · 3·45 허용 · 60 거부("less than or equal to 45"). 1080p = 2.5/초(5초 12.5), 480p = 1/초(5초 5).
  - draft=true 는 1080p 로 줘도 5(=480p 값) — Draft 는 480p 초안.
  - prompt_mode director·precision·없음 모두 12.5(값 차이 없음) · 프롬프트 없이도 견적 통과 · 글만으로 auto 비율 통과 · 4:3 통과.
  - 시작만·**끝만**·시작+끝 모두 통과 · `--image` 1장 통과(= start_image) · `--image` 2장 거부("start_image accepts only one media input") · `--image-references` 거부("Model does not accept --image-references").

## 고치는 것
- 노출 목록 `ALLOWED.video` 의 Kling 계열 맨 앞(4.0 앞 — 계열 안 새 판이 먼저, Nano Banana 3·Seedance 2.5 와 같은 규칙), 표시 이름 "Kling 4.5 Preview". 계열 타일은 `kling` 접두어라 그대로 Kling 타일.
- 길이 범위 3~45초.
- 프레임 전용: 시작·끝 프레임 그림만 받는다. 역할 없는 그림 1장은 에이전트가 `--image`(=시작 프레임)로 보내므로 시작 자리로 센다 → **(시작+역할 없는 그림) ≤ 1 · 끝 ≤ 1 · 영상·오디오 없음.** 끝 프레임 단독 허용(견적). 화면 `videoReferenceError`·에이전트 `_reference_rule_error` 같은 규칙. 이미지 한도 2(넘침 줄 표시용).
- @simage·@eimage 역할 메뉴(FRAME_ROLE_MODELS).
- 프롬프트는 선택 — 그림만 넣고 글 없이 보내면 "(no text)" 자리표시를 인자에서 빼고(MiniMax H3 와 같은 길), 복구 대조도 빈 프롬프트를 받아 준다.
- 숨김: `draft_upscale_model`(Draft 완성용 내부 칸 — draft·draft_job_id 와 같이 숨김, 안 숨기면 첫 값이 자동으로 실려 간다).
- `prompt_mode`: 고급(Set) 창에 보이되 **기본은 'Default'(안 보냄 = 힉스필드 기본)** — 지금 TTS 에만 있는 'Default' 단추 규칙을 모델별 표로 넓힌다. 안 넓히면 enum 첫 값 director 가 늘 실려 CLI 기본(null)과 달라진다.
- MCP: 모델 목록은 CLI 카탈로그를 그대로 쓰므로(`mcp_v2._models`) 고칠 것 없음. 규칙은 에이전트 표가 같이 막는다.

## 하지 않는 것(이유)
- **Draft(480p 초안 → 1080p 완성)**: Seedance 2.5 전용 장치(화면 Draft 알약·완성 단추·서버 예약·복구 대조)가 모델 이름으로 묶여 있다. 넓히면 서버·복구까지 닿는 큰 일 → 이번엔 일반 생성만(480p 는 draft 없이 보통 480p). 필요하면 다음 작업.
- 작은 그림 최소 변: Kling 4.0 은 유료 실측(300px)으로 정했다. 4.5 는 유료 생성 없이는 모른다 → 넣지 않음.
- 수정 창(영상 수정) 모델 목록: 4.5 에 video 입력이 없어 해당 없음.

```vibe-intent
{
  "schema": 1,
  "id": "kling-4-5-preview-2026-12-15",
  "root": "D:/ClaudeCode/MV-hub-S-dev",
  "owner": {"host": "claude", "session": "278661e3-e3c4-4210-8c58-147e4ab57150"},
  "risk": {"level": "minor", "reason": "새 영상 모델 하나를 노출 목록·길이·프레임 규칙 표에 더하고, 고급 창의 'Default' 단추를 모델별 표로 넓힌다. 기존 모델의 값·동작은 그대로(표에 없는 모델은 종전과 같음), 데이터·저장 형식·서버 변경 없음. 커밋 되돌리기로 복구"},
  "goal": "MV 영상 모델 고르기 Kling 타일에 Kling 4.5 Preview 를 넣고, 길이 3~45초·시작/끝 프레임 전용 규칙·prompt_mode Default·Draft 내부 칸 숨김을 CLI 카탈로그와 무료 견적 근거대로 맞춘다",
  "touched_paths": [
    "agent_push.py",
    "frontend/src/lib/useModels.ts",
    "frontend/src/lib/spotlightPromptConfig.ts",
    "frontend/src/lib/seedancePrompt.ts",
    "frontend/src/components/spotlight/SpotlightOptionsBar.tsx",
    "frontend/tests/modelFamilyPicker.test.tsx",
    "frontend/tests/imageModelOptions.test.ts",
    "backend/tests/test_agent_contracts.py"
  ],
  "criteria": [
    {"id": "front-tests", "success": "모델 선택·옵션·참조 규칙·제출 관련 프런트 시험 모두 통과(Kling 4.5 Preview 목록·길이 3~45·프레임 전용 규칙·prompt_mode 기본 없음·draft_upscale_model 숨김 포함)", "failure": "하나라도 실패", "required": true, "verification": ["217f58dc098a419abe2d67c48168b84c"]},
    {"id": "agent-tests", "success": "에이전트 계약 시험 파일 통과(프레임 전용 규칙·이미지 한도 2·(no text) 빼기와 복구 대조 포함)", "failure": "하나라도 실패", "required": true, "verification": ["33628b15df2d428bbef5ad14bde38bbd"]},
    {"id": "build", "success": "프런트 빌드(타입 검사 포함) 통과", "failure": "빌드 실패", "required": true, "verification": ["c797a11073994c60a1328d7637aa14de"]}
  ],
  "decisions": [
    {"choice": "Kling 계열 맨 앞(4.0 앞)", "why": "계열 안에서는 새 판이 먼저인 기존 규칙(Nano Banana 3·Seedance 2.5). 타일 순서·기본 영상 모델(Seedance 2.5)은 안 바뀐다", "alternative": "Kling 4.0 Flash 뒤 — Preview 라 뒤로 미룰 수도 있으나 Jay 가 순서를 말하지 않았다", "revisit": "Jay 가 순서를 바꾸라고 할 때"},
    {"choice": "prompt_mode 는 고르기 전엔 보내지 않는다(Default)", "why": "CLI 기본이 null 이고 두 값의 뜻이 공식 설명에 없다. enum 첫 값을 자동으로 실으면 힉스필드 기본과 다른 요청이 된다", "alternative": "director 자동 선택(코드 0줄) 또는 칸 숨김(기능 빠짐)", "revisit": "힉스필드가 기본값·설명을 공개하면"},
    {"choice": "역할 없는 그림 1장은 시작 프레임으로 받는다", "why": "CLI 의 --image 가 start_image 로 들어간다(견적: 1장 통과·2장은 start_image 하나만이라 거부). 에이전트가 이미 그 플래그로 보낸다", "alternative": "@simage 를 꼭 쓰게 막기 — 되는 조합을 막음", "revisit": "실제 생성에서 --image 가 시작 프레임으로 안 쓰이면"},
    {"choice": "Draft 완성 흐름은 넣지 않는다", "why": "Seedance 2.5 전용으로 서버 예약·복구 대조까지 묶여 있어 범위가 크다", "alternative": "Seedance Draft 장치를 모델 표로 넓히기 — 다음 작업 후보", "revisit": "Jay 가 Kling Draft 를 원할 때"}
  ],
  "evidence": {"target": {"kind": "worktree"}}
}
```

## 진행
- 12-15 CLI·견적·모델 설명 확인 → 기록·계약.
- 12-15 구현(Claude): `useModels.ts`(목록·이름·`draft_upscale_model` 숨김·`keepsNullDefault` 표) · `spotlightPromptConfig.ts`(길이 3~45·프레임 전용 규칙·한도 2·"프롬프트 방식" 이름) · `seedancePrompt.ts`(역할 메뉴) · `SpotlightOptionsBar.tsx`(Default 단추·도움말) · `agent_push.py`(`_FRAMES_ONLY_MODELS`·한도 2·`_PROMPT_OPTIONAL_MODELS` — (no text) 빼기와 복구 대조를 MiniMax H3 와 한 표로).
- 12-15 시험(작업 의도 검사 시험 기록): 프런트 관련 13개 파일 `217f58dc` · 에이전트 계약 `33628b15` · 빌드 `c797a110` 모두 통과 → integrate 검사 ok. `lint:architecture` · `check_code_map`(빠짐 0) · graft build/check(in sync) 통과.
- 12-15 dev 코드 커밋 `0329daae4`. 확인하려면 test_dev 재시작(에이전트 `agent_push.py` 가 바뀜) 뒤 5173 → 영상 → 모델 → Kling 타일.
- 미확인: 유료 생성 0회 — 실제로 끝 프레임만·역할 없는 그림=시작 프레임·글 없이 그림만이 결과까지 되는지는 견적 통과까지만 확인. `prompt_mode` 두 값의 차이 모름. 화면 눈 확인(Jay 5173) 안 함. Draft 완성은 범위 밖.
