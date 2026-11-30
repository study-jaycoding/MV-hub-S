---
status: active
updated: 2026-11-30
---

# ComfyUI Export 비밀값 가림 보강 · Ref/Text 이름 글자 제한 (설계·작업 기록, 2026-11-30)

owner: Codex(구현) · reviewer: 설계·합의·구현에 안 낀 Claude 독립 세션 · status: **완료**(dev ff `a55f93fd..14d4d62a`, 11-30 23:50) · 작업실 = `D:\ClaudeCode\work\comfy-io`(브랜치 `codex/comfy-sec`, 시작 = dev `a55f93fd`) · 선행 = [ComfyUI Import·Export](Comfy안쪽보기_ComfyUI_ImportExport_2026-11-30.md) · 요청 = 헤드 세션 46356923 이 전한 배포 검토(후보 `ca4f63cd` = dev `a55f93fd`, Codex `01a22cb7-ebf8-71c2-9d26-00c48688ffa1` gpt-6.1-sol·high·read-only) **NOT READY** 두 지적. 묶음 중간 빈 칸(Export→Import) 고침은 넣지 않음(Codex `01a22cbb` 합의: A·B 기각, 고친다면 다음 릴리스에 C). 설계 초안 = 세션 4f99e4b4, 23:05 에 헤드 세션 46356923 이 인계받아 합의 지적을 반영.

## 지적 (총괄이 코드로 확인)

1. **높음 — Export 가 원래 워크플로의 민감정보를 그대로 파일에 씀.** `exportComfyWorkflow`(`comfyImportExport.ts:148`)가 쓰는 `publicComfyConfig`(`comfyWorkflow.ts:233`)의 비밀 판별은 이름을 정규화해 목록과 **정확히 같은지만** 본다(`comfyWorkflow.ts:244-245`). 그래서 입력 `openai_api_key`(→ `openaiapikey`)·노드 `_meta.comfy_api_key`·`_meta.local_path`·`_meta.account_email`·`_meta.server_address`·노드의 `inputs` 밖 임의 키가 남는다(`:284-287` 은 키 이름 검사·재귀만). 백엔드 `/export`(`routers/comfy.py:1041-1079`)는 내용을 거르지 않는다. 앱의 팀·개인 키가 들어가는 길은 없고(Codex 확인), 문제는 원문에 이미 든 값이다 — 남이 준 파일을 Import 했다가 Export 해 넘기면 그대로 샌다.
2. **낮음 — Ref/Text 이름(label)이 제어문자·방향 제어문자(U+202E 등)를 받아 줌.** Import 검사(`comfyImportExport.ts:75`)·이름 편집(`useCanvasSession.ts:128`)·표시 판정(`comfyWorkflow.ts:12-13 comfyInputNodeNamed`) 모두 길이·빈 칸만 본다. label 은 표시·Export 에만 쓰이고 id·경로·실행 입력이 아님(Codex 확인) → 표시 혼동. 배포 전이라 낮음도 고침(Jay 규칙).

## 설계 (합의 1차 반영)

### 1. Export 전용 가림 보강 (공용 규칙은 그대로)
- **위치·순서**: Export 전용 함수로 한다(`publicComfyConfig` 의 옵션·기본 결과는 바꾸지 않음 — 공개 씬 파일·백엔드 `comfy_public_params.py` 와 짝). 순서 = 백엔드 `/export` 응답 content → ① 노드 허용 목록 → ② 추가 가림 → 바뀐 content 에 응답의 신뢰 노드 정의를 `cacheComfyMetadata` 로 다시 연결(캐시가 content 문자열에 묶여 있어 빠뜨리면 동적 입력 분류가 실패, `comfyWorkflow.ts:414`) → 기존 `publicComfyConfig` → 봉투.
- **① 노드 수준 허용 목록**: 각 노드는 `class_type`·`inputs`·`_meta.title`(문자열일 때만)만 남기고 나머지 노드 키·`_meta` 의 다른 키는 모두 버린 뒤 `_meta.mvhub` 봉투를 붙인다. `_meta` 가 title 없이 비면 `_meta` 자체를 두지 않는다(봉투 운반 노드 제외). 최상위 항목은 지금처럼 실제 API 노드만. **호환 보장 범위**: ComfyUI 기본 API 열기·검사, MV Hub Import, 옛 판(0534·1329) 파서. 원문 전체를 hidden `PROMPT` 로 받는 사용자 노드의 동작 동일은 보장 밖(`ComfyUI/execution.py:218`, 알려진 한계).
- **② 추가 가림 — 입력 칸**(우선순위 순):
  0. **실제 배선(선)은 모든 이름 판정보다 먼저 보존**하고(최상위 `comfyWorkflow.ts:257`·중첩 `:269` 그대로), **이미 빈 값(null·빈 문자열)은 가림 표시·보충 요구를 만들지 않는다**(지금 그대로).
  1. **기존 정확 일치 비밀 판정이 먼저**: `publicComfyConfig` 의 `secret` 과 같은 이름이면 (0 을 뺀) 값 종류와 상관없이 가린다(지금 그대로 — `api_key: 5`·`token: true` 도 가림). 아래 예외는 이 판정을 약하게 하지 않는다.
  2. **부분 일치 '비밀 의심'**: 정규화 이름(소문자·영숫자만)이 `apikey`·`token`·`secret`·`password`·`passwd`·`credential`·`authorization`·`cookie`·`privatekey`·`accesskey`·`bearer` 중 하나를 포함하면 비밀 의심. 비밀 의심 칸은 값이 숫자·불리언이면 남기고(`max_tokens` 등), 값이 문자열이면서 **신뢰하는 활성 노드 정의가 COMBO 이고 값이 그 선택지 안에 있으면** 남기고(`token_normalization` 등), 선(link)이면 남긴다. 그 밖(정의를 확인 못 한 문자열·선택지 밖 문자열·객체·배열)은 가린다.
  3. **경로 칸**: 정규화 이름이 `path`·`filepath`·`filename`·`directory` 와 같거나 `path`·`dir` 로 끝나고, 값이 절대 경로 모양(드라이브 문자+콜론+슬래시나 역슬래시, 역슬래시 두 개로 시작하는 공유 경로, 슬래시로 시작)이면 가린다. `filename_prefix`="ComfyUI"·상대 경로는 남긴다. **COMBO 예외는 2 의 비밀 의심 판정만 면제**하고 이 경로 규칙과 기존 파일 입력 가림(`comfyWorkflow.ts:237` — LoadImage 업로드 COMBO 등)은 선택지 안 값이어도 그대로 적용한다(`working_dir`="left" 처럼 절대 경로가 아닌 값은 남고, 절대 경로 선택지 값은 가림, 기존 파일 가림과 슬롯 중복 0).
  4. 그 밖의 일반 문자열(프롬프트 등)은 기존 공개 규칙 그대로. 동적 입력 분류 실패는 지금처럼 Export 를 멈춘다(`comfyWorkflow.ts:247`).
- **② 추가 가림 — 입력 값 안 객체(중첩)**: 키에 같은 판정. 정확 일치 키는 지금 `scrubMetadata` 처럼 값 종류와 상관없이 `"<redacted>"`, 부분 일치 키는 숫자·불리언 값이면 남기고 나머지는 `"<redacted>"`. 중첩 값을 가렸으면 그 **최상위 입력 칸**을 가린 칸으로 표시한다. 원래 빈 값(null·빈 문자열)이던 중첩 비밀 키는 공용 정리를 거친 뒤에도 **원래 빈 값으로 되돌린다**(리뷰 L1 — 공용 `scrubMetadata` 가 `"<redacted>"` 로 바꾸는 것을 Export 사본에서만 되돌림, 가림 표시 없음). 정확 일치 비밀 이름 목록은 공용 규칙과 **한 벌**을 같이 쓴다(리뷰 L2).
- **가린 칸 표시**: 최종 content 에 있는 **최상위 입력 필드** 단위로 기존 `comfyPublic.redacted_slots` 와 합쳐 중복 제거, `kind:"input"`, `rerun_blocked:true`. 저장 알림의 `inputsNeeded` 는 같은 목록에서 센다. 결과는 `readComfyEnvelope` 의 comfyPublic 검사(`comfyImportExport.ts:100`)를 통과해야 한다. 최상위 문자열 칸은 받는 쪽이 글로 다시 넣으면 되지만, 중첩 가림으로 표시된 구조 입력(객체·배열)은 보충 검사가 문자열만 받으므로(`sceneComfyInputs.ts:630`) **API 파일을 다시 넣어야 함**(알려진 한계·안내 그대로). 노드 메타만 지우고 입력은 하나도 안 가렸으면 가림 표시를 더하지 않고 저장 알림도 일반 안내(가림·'입력 0개' 알림 없음).
- **보존**: 일반 프롬프트·URL 글·배선·숫자 모양(숫자 보존 편집기 `editWorkflowNumbers`)·`_meta.title`·봉투 내용(입력 노드·이름·역할·노출·배치·가림 표시).
- **알려진 한계**: 자유 글 칸(프롬프트 등)·`_meta.title` 안의 경로·메일·JSON 비밀, URL 안의 사용자 정보·쿼리 토큰(`?token=`), 원문 전체를 읽는 사용자 노드, 구조 입력 보충, 경로 규칙이 덮지 않는 칸(이름이 `folder`·`file` 로 끝나는 칸, 중첩 객체 안의 경로 키, `~/` 로 시작하는 경로 — 다음 보강 후보), 이미 Export 해 둔 파일. 이름 규칙의 결과로 ZWNJ(U+200C)를 쓰는 이름·태그 문자 기반 깃발 이모지 이름도 거절됨(Cf 전체 금지 정책의 의도된 결과 — '모든 이모지 보존'이 아님)(배포 전이라 팀 배포본에는 없음).

### 2. Ref/Text 이름 글자 제한
- **규칙 하나**(`comfyWorkflow.ts` 에 둠): 이름에 제어문자(`\p{Cc}`), 서식 문자(`\p{Cf}` — 방향 제어문자·U+200B·U+2060·U+00AD·U+FEFF 포함, **이모지 결합 ZWJ U+200D 만 허용**), 줄·문단 구분자(U+2028·U+2029), 빈칸처럼 보이는 채움 글자(U+115F·U+1160·U+3164·U+FFA0·U+2800 — 리뷰 L3)가 있으면 쓸 수 없는 이름. 정규식은 `/u` 로, `/g` 는 쓰지 않음(ES2020 대상 확인, Codex). **원문에서 trim 전에** 검사한다(앞뒤 탭·줄바꿈도 거절).
- **이름 편집**: 편집창이 닫기 전에 같은 검사로 안내 "이름에 쓸 수 없는 글자가 있습니다"(영어 번역 포함)를 띄우고 **열어 둔 채 입력한 글을 유지**(20자 오류와 같은 방식, `ComfyInsideView.tsx:73-75`). 세션 명령(`renameComfyInputNode`)도 **pending flush 전에** 같은 검사로 거절 — 저장·Undo 기록 0.
- **Import**: 봉투의 label 에 그런 글자가 있으면 지금 다른 label 위반처럼 **봉투 통째 폐기 → 보통 API 파일로 넣고 안내**.
- **이미 저장된 이름**(옛 판·다른 경로로 들어온 것): `comfyInputNodeNamed` 가 거짓 → 화면은 기본 이름("Ref 1")으로, Export 는 label 을 빼고 씀. id·배정·실행 식별자는 그대로, 저장된 값을 몰래 고치지는 않음(`sceneEdges.ts:596`·`sceneComfyInputs.ts:344` 는 이름·오류 문구에만 영향).

### 하지 않는 것
- `publicComfyConfig` 기본 규칙·백엔드 `comfy_public_params.py`·공개 씬 파일 형식 변경(후속 후보 — 같은 성격 틈이 1329 부터 있음) · 백엔드 변경 · 봉투 형식(v1) 변경 · 묶음 중간 빈 칸.

```vibe-intent
{
  "schema": 1,
  "id": "comfy-export-secret-label-2026-11-30",
  "root": "D:/ClaudeCode/MV-hub-S-dev",
  "owner": {"host": "codex", "session": "01a22aee-1370-73a2-9650-c0e31591a8ee"},
  "risk": {"level": "major", "reason": "남에게 넘기는 파일의 비밀값 가림(보안 경계)과 남이 준 파일의 이름 검사(외부 입력)를 바꾼다(DB·실행 프로토콜·봉투 형식·백엔드 변경 없음)"},
  "goal": "배포 검토 NOT READY 두 지적을 고친다. (1) ComfyUI Export 는 Export 전용 함수로, 백엔드 응답 content 의 노드마다 class_type·inputs·_meta.title(문자열)만 남기고 다른 노드 키·_meta 키를 모두 버린 뒤, 입력 칸을 가린다: 실제 배선은 이름과 상관없이 먼저 보존하고 이미 빈 값은 가림 표시를 만들지 않으며, 기존 정확 일치 비밀 이름은 그 밖의 값 종류와 상관없이 먼저 가리고, 이름에 apikey·token·secret·password·passwd·credential·authorization·cookie·privatekey·accesskey·bearer 가 든 비밀 의심 칸은 숫자·불리언·신뢰 정의 COMBO 의 선택지 안 값만 남기고 가리며, 경로 계열 이름 칸의 절대 경로 값은 COMBO 선택지 안 값이어도 가리고 기존 파일 입력 가림도 그대로 둔다. 입력 값 안 객체 키도 같은 판정으로 가리고 그 최상위 칸을 표시한다. 바뀐 content 에 신뢰 노드 정의를 다시 연결한 뒤 기존 publicComfyConfig 를 거쳐 봉투를 붙이며, 가린 칸은 최상위 입력 필드 단위로 기존 redacted_slots 와 중복 없이 합쳐 rerun_blocked 로 받은 쪽 실행 전 검사가 막게 하고 저장 알림 수도 같은 목록에서 센다. 공개 씬 파일용 publicComfyConfig 기본 규칙과 백엔드는 바꾸지 않는다. (2) Ref/Text 이름에 제어문자·서식 문자(ZWJ 만 허용)·줄/문단 구분자·빈칸처럼 보이는 채움 글자가 있으면(trim 전 원문 기준) 이름 편집은 편집창을 연 채 안내하고 세션 명령도 pending flush 전에 거절해 변경·기록 0, Import 는 봉투를 통째 버리고 보통 API 로 넣으며, 이미 저장된 그런 이름은 화면에 기본 이름으로 보이고 Export 에서 빠진다(id·배정 불변). (헤드 세션 46356923 배포 검토 전달, Codex 01a22cb7 지적, 합의 1차 지적 반영)",
  "touched_paths": [
    "frontend/src/lib/comfyImportExport.ts",
    "frontend/src/lib/comfyWorkflow.ts",
    "frontend/src/features/canvas/useCanvasSession.ts",
    "frontend/src/components/scene/ComfyInsideView.tsx",
    "frontend/src/lib/i18n.ts",
    "frontend/tests/comfyImportExport.test.ts",
    "frontend/tests/comfyImportExportUi.test.tsx",
    "frontend/tests/comfyWorkflow.test.ts",
    "frontend/tests/canvasComfyCommands.test.tsx",
    "frontend/tests/comfyInsideView.test.tsx",
    "frontend/tests/comfyPublicWorkflow.test.tsx",
    "docs/CANVAS_SCENE_STORAGE.md"
  ],
  "criteria": [
    {"id": "sec-export", "success": "Import 할 수 있는 정상 API 파일에 노드 _meta.comfy_api_key·_meta.local_path·_meta.account_email·_meta.server_address·노드의 inputs 밖 임의 키(값에 키·경로·메일), 입력 openai_api_key·auth_token·private_key·access_key·passwd·bearer(문자열), 경로 칸 image_path(드라이브 절대 경로)·file_path(공유 경로)·directory(슬래시 절대 경로), 입력 값 안 객체의 별칭 비밀 키를 넣고 Export 하면 결과 파일 문자열에 그 값이 하나도 없고, 노드는 class_type·inputs·_meta(title·운반 노드의 mvhub 만)만 가진다 · 기존 정확 일치가 우선: api_key 숫자·token 불리언 값도 가려진다 · 배선·빈 값: 정확 일치 이름(최상위·중첩)이어도 실제 배선은 그대로(comfyPublicWorkflow.test.tsx 의 중첩 배선 사례의 Export 대응), 이미 빈 비밀 칸은 슬롯·보충 요구 0, 원래 빈 값이던 중첩 비밀 키는 Export 결과에서도 원래 빈 값(null·빈 문자열) 그대로 · 경로 COMBO: working_dir left 는 그대로, model_path 의 절대 경로 선택지 값은 가려짐, LoadImage 업로드 COMBO 는 기존 파일 가림 유지·중복 슬롯 0 · 거짓 양성 0: 비밀 의심 이름의 숫자 값(max_tokens 512, 중첩 객체 안 포함)·신뢰 정의 COMBO 의 선택지 안 값(token_normalization)·선·filename_prefix ComfyUI·상대 경로·일반 프롬프트(URL 글 포함)·_meta.title·큰 정수 모양은 그대로, 선택지 밖 값의 비밀 의심 COMBO 칸은 가려진다 · 가린 칸은 최상위 입력 필드 단위로 빈 값이 되고(중첩 가림은 그 최상위 칸 표시) 봉투 comfyPublic.redacted_slots 에 kind input 으로 중복 없이 있고 rerun_blocked true, 저장 알림의 다시 넣을 입력 수가 그 목록 수와 같고, 노드 메타만 지운 경우 가림 알림이 없다 · 동적 입력 카드도 신뢰 노드 정의 재연결로 Export 가 성공하고 결과가 readComfyEnvelope 를 통과해 다시 Import 하면 가림 표시가 cfg 로 돌아온다 · Export 는 카드·선·저장·Undo 를 바꾸지 않는다. 확인: frontend tests/comfyImportExport.test.ts·tests/comfyImportExportUi.test.tsx 파일 전체 통과", "failure": "별칭·_meta·임의 키·경로 값 누출, 기존 정확 일치 가림 약화, 숫자·선택지·프롬프트 칸이 가려져 워크플로가 깨짐, 가린 칸 표시 유실·중복으로 빈 값 그대로 실행·알림 수 틀림, 동적 입력 카드 Export 실패", "required": true, "verification": ["87751d3b89dc4ad6a103beb327921d70"]},
    {"id": "sec-public-same", "success": "공개 씬 파일·씬 Export 가 쓰는 publicComfyConfig 의 기본 결과는 이번 변경 전과 같다(기존 공개 사본 시험 기대 그대로, 백엔드 변경 0). 확인: frontend tests/comfyPublicWorkflow.test.tsx·tests/scenes.test.ts 파일 전체 통과", "failure": "공용 규칙이 바뀌어 백엔드 짝과 어긋남", "required": true, "verification": ["7e6185cca2ec475c9a41da5367cf5d8e"]},
    {"id": "label-chars", "success": "Ref/Text 이름에 제어문자(Cc)·서식 문자(Cf — 방향 제어문자 U+061C·U+200E·U+200F·U+202A-U+202E·U+2066-U+2069, U+200B·U+2060·U+00AD·U+FEFF 포함, ZWJ U+200D 만 허용)·U+2028·U+2029·빈칸처럼 보이는 채움 글자(U+115F·U+1160·U+3164·U+FFA0·U+2800)가 있으면(앞뒤 탭·줄바꿈처럼 trim 하면 사라지는 것 포함) 편집창은 닫히지 않고 '이름에 쓸 수 없는 글자가 있습니다' 안내와 함께 입력한 글이 남으며, 세션 명령은 pending 이 있어도 flush 전에 거절되어 카드·저장·Undo 기록이 바뀌지 않고, Import 는 봉투를 통째 버리고 보통 API 파일로 넣으며 안내, 이미 저장된 그런 이름은 안쪽 화면에 기본 이름(Ref 1 등)으로 보이고 Export 파일 봉투에 label 이 없으며 입력 노드 id·배정·실행 식별자는 그대로다 · 이모지 결합(ZWJ)·한글·가운데 공백 포함 정상 이름과 20자 규칙은 그대로 된다. 확인: frontend tests/comfyWorkflow.test.ts·tests/comfyImportExport.test.ts·tests/canvasComfyCommands.test.tsx·tests/comfyInsideView.test.tsx 파일 전체 통과", "failure": "제어·서식 문자 이름 저장·표시, 정상 이름 거절, 거절인데 기록이 남거나 편집 글이 사라짐, 기본 이름 표시가 실행 식별자를 바꿈", "required": true, "verification": ["6f19389c065c4020aaf4a6ff0276f86f"]},
    {"id": "frontend-full", "success": "frontend 전체 vitest 통과", "failure": "다른 화면 회귀", "required": true, "verification": ["1e36cd96309f4bc08aecbd64552a211c"]},
    {"id": "build-lint", "success": "frontend build·lint:architecture 0, check_code_map 문서에 없는 것 0, gen_inventory --check 통과", "failure": "타입·경계·코드 지도·생성 목록 낡음", "required": true, "verification": ["0d037b85d23d41e28c144d366e86d00d"]}
  ],
  "decisions": [
    {"choice": "가림 보강은 Export 전용 함수(응답 → 허용 목록·추가 가림 → 신뢰 정의 재연결 → 기존 publicComfyConfig → 봉투), publicComfyConfig 기본 규칙은 그대로", "why": "공용 규칙은 백엔드 comfy_public_params 와 짝이고 공개 씬 파일 형식에 묶임 · 이번 배포 델타의 새 누출 경로는 Export · 씬 공개 파일의 같은 성격 틈은 1329 부터 있던 것 · 노드 정의 캐시가 content 문자열에 묶여 재연결이 없으면 동적 입력 분류가 실패", "alternative": "공용 규칙을 부분 일치로 · publicComfyConfig 에 옵션 추가", "revisit": "씬 공개 파일 보강 후속 작업 때"},
    {"choice": "노드 수준은 허용 목록(class_type·inputs·_meta.title), 입력은 배선 보존·빈 값 제외가 먼저, 그다음 기존 정확 일치 우선 + 부분 일치 비밀 의심(숫자·불리언·신뢰 COMBO 선택지 안 값만 예외) + 경로 계열 이름의 절대 경로 값(COMBO 예외 없음, 기존 파일 가림 그대로)", "why": "노드 키·_meta 는 ComfyUI 기본 실행·열기와 MV Hub·옛 판 파서가 title 외에 읽지 않음(원문을 hidden PROMPT 로 읽는 사용자 노드는 보장 밖) · 입력은 실행에 쓰여 허용 목록으로 못 줄임 → 이름으로 넓게 거는 부분 일치는 정상 칸(max_tokens·COMBO)을 깨지 않게 예외를 두되 기존 정확 일치는 예외 없이 우선 · 경로는 배포 검토 권고 범위(비밀·경로 필드 별칭)", "alternative": "모든 문자열에 경로·메일 정규식", "revisit": "자유 글 칸 누출 사례가 나오면"},
    {"choice": "가린 칸 표시는 최종 content 의 최상위 입력 필드 단위·기존 목록과 중복 제거, 알림 수도 같은 목록", "why": "받은 쪽 실행 전 검사·저장 알림이 같은 기준이어야 빈 값 실행·틀린 안내가 없음 · 보충 검사는 문자열만 받아 중첩 가림 구조 입력은 API 재교체가 필요", "alternative": "중첩 경로 단위 표시", "revisit": "구조 입력 보충이 필요해지면"},
    {"choice": "이름 글자 제한은 Cc·Cf(ZWJ 만 허용)·줄/문단 구분자 규칙 하나를 trim 전 원문에 적용하고 편집창·세션 명령·Import·표시 판정이 같이 씀", "why": "Cf 전체가 방향 제어·보이지 않는 글자를 한 번에 덮음 · trim 뒤 검사는 앞뒤 제어문자를 놓침 · 세 곳이 어긋나면 한쪽 길로 들어온 이름이 화면에 보임 · 편집 글을 지우지 않는 것은 20자 오류와 같은 방식 · 저장된 값은 몰래 고치지 않고 표시·Export 에서만 뺌", "alternative": "편집창에서 입력 자체를 막기", "revisit": "—"}
  ],
  "evidence": {
    "target": {"kind": "revision", "revision": "14d4d62ab789ed5c3c61ecf513547294e7e73e37"},
    "design_sessions": [{"host": "claude", "session": "4f99e4b4-ffdc-4a9c-ab6f-0ae8e2c3e8b0"}, {"host": "claude", "session": "46356923-b93c-41d7-8cae-e4f4ac5ae43a"}, {"host": "codex", "session": "01a22ad2-b01f-7831-b56c-7947609406c6"}],
    "consensus": [
      {"host": "claude", "session": "260ac607-6533-4ff0-a014-c091aa1101de", "transcript": "C:/Users/FX-PC06/.claude/projects/D--ClaudeCode/260ac607-6533-4ff0-a014-c091aa1101de.jsonl"},
      {"host": "codex", "session": "01a22ad2-b01f-7831-b56c-7947609406c6", "transcript": "C:/Users/FX-PC06/.codex/sessions/2026/11/30/rollout-2026-11-30T13-59-40-01a22ad2-b01f-7831-b56c-7947609406c6.jsonl"}
    ],
    "review": {"host": "claude", "session": "13291982-e941-429f-b768-602dc925dc6e", "transcript": "C:/Users/FX-PC06/.claude/projects/D--ClaudeCode/13291982-e941-429f-b768-602dc925dc6e.jsonl"}
  }
}
```

## 합의 지적과 판정

| 출처 | 번호 | 심각도 | 내용 | 판정 |
|---|---|---|---|---|
| Codex 01a22ad2 (1차) | 1 | 높음 | 숫자·COMBO 예외가 기존 정확 일치 가림(`api_key:5`·`token:true`, `comfyWorkflow.ts:256`)을 약하게 하면 안 됨 · COMBO 예외는 신뢰 정의·선택지 안 값만 | 반영(정확 일치 우선·예외는 부분 일치에만, '숫자는 비밀일 수 없음' 근거 삭제) |
| Codex 01a22ad2 (1차) | 2 | 중간 | 정의 없는 문자열 '모두 가림'은 프롬프트 보존과 충돌 | 반영(비밀 의심 이름에만 한정, 일반 문자열은 기존 규칙, 분류 실패는 Export 중단) |
| Codex 01a22ad2 (1차) | 3 | 중간 | Export 전용 함수·순서(신뢰 정의 재연결) 확정 | 반영 |
| Codex 01a22ad2 (1차) | 4 | 중간 | 가린 칸 단위(최상위 입력 필드)·중복 제거·알림 수 같은 목록·구조 입력 보충 한계·메타만 지운 경우 구분 | 반영 |
| Codex 01a22ad2 (1차) | 5 | 중간 | 이름 검사는 trim·flush 전, 편집창도 닫기 전 검사 | 반영(`ComfyInsideView.tsx` 범위 추가) |
| Codex 01a22ad2 (1차) | 6 | 낮음 | 허용 목록 호환 보장 범위 한정(hidden PROMPT 사용자 노드) | 반영(알려진 한계) |
| Claude 260ac607 (1차) | 1 | 중간 | 경로 칸(`image_path` 등 절대 경로)·별칭 `privatekey`·`accesskey`·`passwd`·`bearer` 누락 | 반영(경로 계열 규칙·단어 추가·시험 사례·`filename_prefix` 거짓 양성 사례) |
| Claude 260ac607 (1차) | L1 | 낮음 | 중첩 객체의 부분 일치에도 숫자·불리언 제외 | 반영(정확 일치 키는 지금 그대로) |
| Claude 260ac607 (1차) | L2 | 낮음 | `\p{Cf}` 전체 금지·ZWJ 만 허용 | 반영 |
| Claude 260ac607 (1차) | L3 | 낮음 | 금지 글자에 편집창이 닫혀 입력 글이 사라짐 | 반영(Codex 5 와 같음) |
| Claude 260ac607 (1차) | L4 | 낮음 | 알려진 한계에 URL 쿼리 토큰·자유 글 칸 JSON 비밀 | 반영 |
| Claude 260ac607 (2차) | — | — | 계약 `7b88fed9` 합의(VIBE-AGREE) | 합의 |
| Claude 260ac607 (2차) | L5 | 낮음 | 경로 계열에 `folder`·`file` 로 끝나는 칸·중첩 객체 경로 키·`~/` 경로 없음 | 기록(알려진 한계·다음 보강 후보, 계약 문구 불변) |
| Codex 01a22ad2 (2차) | 1 | 중간 | 정확 일치에도 기존 배선 보존·빈 값 제외를 먼저(`comfyWorkflow.ts:257`·`:269`) · 중첩 배선 시험의 Export 대응 사례 | 반영(규칙 0·sec-export 사례) |
| Codex 01a22ad2 (2차) | 2 | 중간 | COMBO 예외는 비밀 의심만 면제 — 경로·기존 파일 가림은 그대로, 사례(working_dir·model_path·LoadImage) | 반영 |
| Codex 01a22ad2 (2차) | 3 | 낮음 | Cf 전체 금지로 ZWNJ·태그 깃발 이모지 이름도 거절됨을 한계로 | 반영(알려진 한계) |
| Codex 01a22ad2 · Claude 260ac607 (3차) | — | — | 계약 `c8a49875` 양측 합의(VIBE-AGREE) | 합의 |
| Codex 01a22ad2 · Claude 260ac607 (4차) | — | — | 리뷰 낮음 R1·R2·R3b 반영 계약 `b44e4b4d` 양측 합의(VIBE-AGREE), R3a 는 Codex 독립 판단으로 유지 | 합의 |

## 리뷰 지적과 판정

리뷰 1차 = Claude `13291982`(읽기 전용 `--tools Read,Grep,Glob --strict-mcp-config`), 대상 `d4830db0`(지문 `17b03774…`) **PASS**(VIBE-REVIEW-PASS) · 같은 지문의 시험 기록 5개 통과(sec-export 99 · sec-public-same 140 · label-chars 469 · build-lint · frontend-full 9,354/11 skip) — 아래 낮음을 배포 전에 고치므로 고친 판으로 재확인·시험 기록 다시.

| 번호 | 심각도 | 내용 | 판정 |
|---|---|---|---|
| R1 | 낮음 | 원래 빈 값이던 중첩 비밀 키가 공용 정리(`comfyWorkflow.ts:270`)로 `"<redacted>"` 가 됨(이전부터 같음) | 고침(Export 사본에서 원래 빈 값으로 되돌림 — 계약 갱신) |
| R2 | 낮음 | 정확 일치 비밀 목록이 두 벌(`comfyImportExport.ts:129`·`comfyWorkflow.ts:245`) | 고침(한 벌 공유) |
| R3a | 낮음 | `tokenizer`·`stop_tokens` 같은 정의 없는 STRING 칸도 가려짐(설계상 감수) | 그대로(Codex `01a22ad2` 독립 판단 4차: '끝말 token 만'으로 좁히면 `auth_token_comfy_org` 같은 접미사 인증값을 놓침(`comfy_api_nodes/util/_helpers.py:41`) · 기본 노드에 `tokenizer`·`stop_tokens` STRING 입력 선언 없음 · 외부 노드의 거짓 양성은 가림 표시·보충 요구로 드러나 누출보다 안전 — 알려진 한계) |
| R3b | 낮음 | Cf 가 아닌 빈칸 모양 글자(U+3164·U+2800 등) 이름 | 고침(채움 글자 금지 — 계약 갱신) |

## 통합 검증

- 구현 = Codex `01a22aee`(작업실, workspace-write·gpt-6.1-sol·high — 로그 workdir·sandbox 줄 확인) 2회: 1차 → 작업실 커밋 `88e27af5`(코드)·`d4830db0`(문서), 리뷰 낮음 고침 → `51b12b41`(코드)·`14d4d62a`(문서). 1차 출력의 `comfyImportExport.ts` CRLF 는 커밋 전에 LF 로 맞춤.
- 합의 = Codex `01a22ad2`·Claude `260ac607` 4차까지(`f15ccb12` → `7b88fed9` → `c8a49875` → `b44e4b4d`), 리뷰 = Claude `13291982` 1차 PASS(`17b03774`) → 재확인 PASS(`39cd2c49`).
- 시험 기록(dev 작업 트리 지문 `39cd2c49` = 후보, stable_target true): sec-export `87751d3b` 107 통과 · sec-public-same `7e6185cc` 140 · label-chars `6f19389c` 492 · build-lint `0d037b85`(build·lint:architecture·check_code_map 0·gen_inventory --check) · frontend-full `1e36cd96` 9,377 통과·11 건너뜀.
- `guard.py check --stage integrate --revision 14d4d62a` ok → dev `git merge --ff-only 14d4d62a`(스테이징 비었음 확인 뒤 같은 명령 안에서 add·ff).
- 미확인: 실제 ComfyUI·Cloud 에서 Export 파일 열기(ComfyUI 꺼짐·유료 노드 실행 안 함), 실제 브라우저 화면(5173 — Jay 확인 몫).
