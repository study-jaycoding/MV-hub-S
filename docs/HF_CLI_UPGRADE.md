---
updated: 2026-12-22
status: active
---

# Higgsfield CLI 업그레이드 절차

우리 앱은 `@higgsfield/cli` 를 로컬에서 실행해 생성물을 만들고 수집한다. **CLI 는
필드명·플래그·출력 형식을 조용히 바꾼다**(실제 사례: 0.2.x→1.x 에서 `job_set_type→job_type`,
`created_at` epoch→ISO, `account transactions` list→`{items}`, seedance 단일 `--medias` →
역할별 `--image/video/audio-references`·`--start/end-image` 로 분리, boolean 파라미터 엄격검증
(`--generate_audio True` 거부 → 소문자 `true`)).
그래서 CLI 버전은 **의도적으로 pin** 하고, **올릴 때마다 계약 스모크로 검증**한다. `@latest`
자동설치는 쓰지 않는다(HF 가 breaking 을 자주 낸다).

> [!NOTE]
> **이 예외는 `c233cdce` 에서 해소됐다.** pin 파일 누락·읽기 실패·빈 값은 손상 상태로 취급한다.
> `setup_clone_git.ps1` 은 의존성 설치 **전에** 실패 종료하고,
> `backend/app/routers/ingest.py` 는 에이전트 실행 bat 생성을 **503 으로 중단**한다.
> `update_cli.bat` 은 `hf_cli_version.txt` 의 정확한 버전만 설치한 뒤 실제 버전을 다시 검증한다.
> 버전 미지정·`@latest` 폴백은 어느 경로에도 없다.

## 버전 pin 단일 출처

- `hf_cli_version.txt` (저장소 루트) — 한 줄, 지금 `1.2.5`(2026-12-22).
- 이 값을 런처(`MV_agent.bat`)·업데이트(`update_cli.bat`)·릴리스(`release/make_release.ps1`)·
  서버 생성 bat(`backend/app/routers/ingest.py`)·초기설치(`setup_clone_git.bat`)가 모두 읽어
  **정확히 이 버전**을 설치/검증한다. `MV_agent.bat` 은 매 실행 때 설치본이 pin 과 다르면 교정한다.

## dev 전용 공식 실행 파일 검증 (2026-10-28)

사용자 승인으로 npm 패키지 대신 공식 GitHub Windows 실행 파일을 검증할 수 있다.
`v1.2.3`의 npm 패키지는 조회 시점에 없었지만 GitHub Windows 배포 자산은 존재했다.
공식 아카이브의 SHA-256을 릴리스 digest와 `checksums.txt` 양쪽에 대조한 뒤 일반 파일
`hf.exe`만 추출한다. dev에서는 `.mvhub-runtime/higgsfield/higgsfield.exe`로 보관한다.
이 폴더는 기존 Git 제외 대상이며 원래 exe의 바이트는 이름을 바꿔도 보존한다.

저장소 pin과 실행 중 앱을 먼저 바꾸지 않고 후보를 검증한다.

```powershell
.\.venv\Scripts\python.exe tools\hf_cli_contract_smoke.py --cli .\.mvhub-runtime\higgsfield\higgsfield.exe --expected-version 1.2.3
```

런처는 pin과 버전이 일치하는 기존 `runtime/higgsfield` 번들, dev 전용 exe, 전역 CLI
순서로 선택한다. dev exe를 선택하면 그 디렉터리를 자식 프로세스 PATH 앞에 넣어
백엔드와 작업자가 같은 exe를 사용한다. 현재 실행 중인 프로세스는 바뀌지 않는다.
pin 변경·재시작은 독립 리뷰 및 진행 작업 확인 뒤 수행한다.

이 dev 로컬 pin 변경은 커밋·main·배포 후보·작업자 배포에 포함하지 않는다. 실제 배포에는
native exe를 지원하는 설치·업데이트·릴리스 계약의 별도 확인이 필요하다. npm manifest를
1.2.3으로 위조하거나 전역 설치를 교체하지 않는다. 상세 결과는
[예약 개선 작업 기록](status/hf_improvements_2026-10-27.md)에 남긴다.

## 선제 준비 (새 버전이 오기 전에)

CLI 소스는 비공개고, `higgsfield-ai/cli` GitHub 의 **릴리스 노트 본문은 비어 있다**(확인됨) —
노트로는 변경을 못 안다. 대신 버전 태그별 `MODELS.md`(모델·파라미터 스키마)·`README.md`가
상세하니, **pin ↔ 최신 diff** 로 param/플래그/모델 변경을 설치 전에 미리 본다.

```
python tools/hf_cli_check_update.py
```

- 새 버전이 있으면 `MODELS.md`/`README.md` 의 pin→최신 diff 를 출력한다(예: seedance
  `medias`→`image_references` 같은 변화가 여기서 잡힌다).
- **한계**: 출력 JSON 형식 변경(job_type/created_at/transactions 등)은 문서에 안 나온다 →
  설치 후 스모크로 확정한다(아래).
- **무료 알림**: GitHub `higgsfield-ai/cli` 를 Watch → Custom → Releases 로 구독하면 새 버전
  릴리스 시 이메일이 온다(코드 0).

## 버전 올리는 절차 (bump)

> [!IMPORTANT]
> **순서 주의**: 스모크의 첫 검사가 `version == pin` 이므로 **pin 을 먼저 바꾸고
> `update_cli.bat` 으로 그 버전을 설치한 뒤** 검증한다. 새 CLI 를 깔아두고 pin 을 그대로 두면
> `version == pin` 이 FAIL 이라 릴리스 게이트를 통과할 수 없다. 다만 스모크는 그 뒤의 계약
> 검사를 **끝까지 계속 실행**하므로, 필드·플래그가 무엇이 바뀌었는지 진단 자료로는 쓸 수 있다.

1. `hf_cli_version.txt` 를 새 버전으로 바꾼다. **아직 커밋·릴리스하지 않는다.**
2. 그 pin 대로 한 PC 에 설치: `update_cli.bat` (또는 `npm install -g @higgsfield/cli@<새버전>`)
3. 로그인 + workspace 선택 상태에서 **계약 스모크** 실행:
   ```
   python tools/hf_cli_contract_smoke.py
   ```
4. 결과 판정:
   - **FAIL 이 있으면 → 절대 릴리스 금지.** 어느 계약이 깨졌는지 보고, 아래 "필드를 읽는 곳"의
     해당 매핑을 `x.get(a) or x.get(b)` 폴백 등으로 고친 뒤 스모크를 다시 통과시킨다.
   - **WARN 은 확인 권장.** 특히 seedance 미디어 계약 WARN(모델 스키마에 `medias` 재등장)은
     **seedance 영상을 운영에서 쓰면 릴리스 차단**으로 취급한다(agent_push 의 seedance 경로 재작성 + 유료 실측 필요).
5. **Jay 가 유료 실측을 명시적으로 승인한 경우에만** 소액 생성 1건으로
   `generate create ... --wait --json` 실제 결과를 확인한다. 승인이 없으면 이 단계는 건너뛴다.
   (무료 스모크는 실제 생성 응답과 과금 경계를 확인하지 못한다 — 한계로만 기록해 둔다.)
6. 스모크 통과 후 pin 변경과 호환 코드 수정을 **함께 `dev` 에 커밋**한다.
7. 릴리스는 여기서 바로 만들지 않는다. 프로젝트 절차(루트 `CLAUDE.md`·`AGENTS.md` 안전선)를 따른다 —
   **`dev` 검증 → Jay 지시로 `main` 반영 → 릴리스 폴더를 `origin/main` 에 맞춘 뒤 거기서 제작**.
   릴리스 스크립트는 빌드 원본뿐 아니라 완성된 ZIP 안의 pin·npm package 버전까지 다시 비교한다.
   작업자는 이후 `update_release.bat` 만 실행하면 코드와 해당 CLI 가 함께 교체된다.

## CLI 출력/플래그를 읽는 곳 (계약이 깨지면 여기를 고친다)

- `backend/app/services/cli_bridge.py` — `parse_job`(model/result_url/created_at/status/params),
  `list_models`, `get_model_params`, `estimate_cost`, 상태 정규화(`_STATUS_MAP`).
- `agent_push.py` — 생성 실행 인자 조립(`_role_flag`·`--image`·seedance `--*-references`),
  `model list`/`model get` 캐시, `account transactions` 소비, `result_url` 의 `user_<id>` 추출.
  boolean 파라미터는 `_param_flags`(agent_push.py)·`_param_args`(cli_bridge.py) 가 소문자 `true`/`false` 로 직렬화(1.x 엄격검증).
- `backend/app/services/mcp_ingest.py` — MCP `show_generations` 항목 → CLI list 형태. ★계약(2026-08-27 실측):
  영상 항목의 `results.thumbnailUrl` 은 결과 포스터가 아니라 **첫 입력 이미지**(`params.medias[0].data.url`)다 →
  영상은 버리고 이미지도 입력과 같은 `thumbnailUrl`/`minUrl` 은 버린다. `type`(image|video) 은 `result_media_type`
  으로 `parse_job` 에 전달해 확장자 판정보다 우선한다. 진짜 영상 포스터(`…_thumbnail.webp`)는 CLI `generate get/list` 만 준다.
- 원칙: **raw CLI 출력 필드는 단일 키로 읽지 말고 `x.get(new) or x.get(old)` 폴백**으로 읽어
  개명에 견디게 한다. 내부 표준 필드명(model=job_set_type 등)은 유지한다.
- `agent_push.py` 는 서버가 팀원에게 배포하는 **단독 스크립트**라 backend 를 import 하지 못한다 —
  같은 폴백 로직을 복제하되 주석으로 "cli_bridge 와 동기" 를 남긴다.
- **프론트 `frontend/src/lib/useModels.ts` `HIDDEN_PARAMS`** — CLI 가 model 스키마에 미디어/참조
  param 을 새 이름으로 노출하면(예: `medias`→`image_references`/`video_references`/`audio_references`/
  `start_image`/`end_image`) 옵션 UI 가 정체불명 텍스트칸으로 렌더한다. 참조는 '참조 픽커'가
  담당하므로 새 이름을 이 숨김목록에 추가한다(generate_audio 같은 스칼라 옵션은 노출 유지).

## 스모크가 검증하는 것 (`tools/hf_cli_contract_smoke.py`)

version==pin, `model list`(job_type|job_set_type·display_name), `model get`(params[].name),
`account status`(email·credits), `account transactions`(list|{items} + item 의 created_at/credits),
`workspace list`(id·is_selected·credits·plan_type), `generate list`(bare list·result_url·created_at
파싱·id/status/params·user_ 패턴), `generate cost`(credits_exact|credits),
`generate create --help`(**필수 media flag 존재** 확인 — `--medias` 자체를 검사하지는 않는다),
seedance 모델 스키마(`image_references` 존재, `medias` 가 있으면 **재등장 WARN**),
**boolean 직렬화 계약**(`--generate_audio True` 거부·소문자 `true` 통과 = 우리의 소문자 직렬화가 필수임을 확인).

스모크는 **코드보다 관대하면 안 된다**(통과했는데 코드가 깨지는 오탐 방지). CLI 출력을 새로
읽는 코드가 생기면 스모크에도 그 계약 검증을 추가한다.

## 최근 검증 — 1.2.2 → 1.2.5 (2026-12-22)

- 후보를 별도 npm prefix 에 받아 비교: 모델 160개 목록·옵션·규칙과 `generate list` 모양이 같고, 명령 도움말은 `generate cost`·`create` 에 `auto`·`--use-case` 만 더해졌다. `MODELS.md`·`README.md` 변경 없음. 무료 계약 스모크 **41 PASS / WARN·FAIL 0**. 로그인 설정 지문 그대로.
- 유료 실측은 Muse Video 2.0 늘리기 1회(4크레딧, 정상). 상세는 [작업 기록](status/CLI125_Muse늘리기_2026-12-22.md).

## 후속 후보 검증 — 1.1.26 → 1.2.2 (2026-10-20)

- 사용자 지시: dev2의 전달받은 후속까지 구현. 원본 부하 실측을 보존하기 위해 cd280149 격리 소스에서 pin만 올리고 후보 런타임을 별도 준비했다. 원본·전역 설치를 바꾼 결과가 아니다.
- 공식 Windows 아카이브 SHA-256 `c759ad937b5c3d84b59e66448799235ea60232191fd526aee1c202f0e47a83ff` 검증 후 실행했다. 실제 버전은 `1.2.2`, 빌드 `53301eadf7311fc6a6a4c024cf4aff432028e974`이다.
- 공식 npm 패키지와 검증한 바이너리를 후보 `runtime/higgsfield`에 묶었다. 작성자 보고와 전달 로그의 기존 `tools/hf_cli_contract_smoke.py` **34 PASS / WARN 0 / FAIL 0**은 `cli-1.2.2/hf.exe` 직접 실행 결과다. 실제 앱이 선택하는 JS wrapper/runtime 경로의 검증은 dev2 인수 중이며 이 34개로 대신하지 않는다. 로그는 상태·검사명만 저장하며 계정·거래·결과 URL 원문은 남기지 않았다.
- `seedance_2_5`의 480p Draft와 실제 원격 작업 완성을 기존 요청·견적·worker ACK에 연결했다. 모델 스키마의 `draft`, `draft_job_id`와 제약은 무료 조회로 확인했다. 기존 옵션 복원/일반 생성에서 이전 `draft_job_id`가 재사용되지 않으며, MCP raw ID 입력도 거절한다.
- 원본 적용·통합 회귀·유료 생성/완성·최종 설치/업데이트·배포는 별도다. CLI만 올렸다고 실제 과금이나 모든 새 프로젝트/소스 기능 연동까지 검증한 것으로 표시하지 않는다. 현행 반영 절차와 안전선은 위 절을 그대로 따른다.

## 최근 검증 — 1.1.25 → 1.1.26 (2026-10-01)

- 아래 09-28 사전 검토(다른 세션)를 이어 받아 절차대로 확인했다. 후보는 **별도 npm prefix** 에 설치했다 —
  전역 CLI(1.1.25)와 실사용 설치본은 바꾸지 않았다. 설치 때 1.1.26 의 체크섬 검증이 통과했다. 후보 빌드 `69f3a33c`.
- pin 을 먼저 1.1.26 으로 바꾸고 후보를 PATH 앞에 둔 채 무료 계약 스모크: **34 PASS / WARN·FAIL 0**(`version == pin` 1.1.26 확인).
- 추가 조회(무료): `model list` 가 옛·새 모두 **98개로 같고**, 98개 모델의 `model get` 파라미터 스키마 **차이 0**.
  전역 선택 워크스페이스는 앞뒤로 바뀌지 않았다. `MODELS.md`·`README.md` 도 변경 없음(`hf_cli_check_update.py`).
- pin 관련 시험 7파일 83 통과(`test_cli_pin_reader`·`test_update_cli_batch`·`test_cli_tool_safety`·`test_agent_workspace_env_pin`·
  `test_console_panel`·`test_sparse_checkout_scripts`·`test_select_release_backups`).
- **하지 않은 것**: 유료 생성 실측(5단계 — Jay 별도 승인 필요), 호출별 workspace 환경의 거래 조회, 실제 create 의 과금 공간 고정.
  CLI 쪽 변경이 설치 검증과 `website secrets set` 플래그뿐이라(사전 검토) 우리 생성 경로와 무관하다고 판단했지만, 실과금 경로는
  이번에 다시 증명한 것이 아니다 — 적용 뒤 첫 실사용 생성의 완료·과금 공간을 확인한다.
- 배포: 릴리스는 이 후보 prefix 를 `-HiggsfieldRoot` 로 지정해 고정 릴리스 폴더에서 만들고, ZIP pin·npm manifest·번들
  `hf.exe version` 이 1.1.26 인지 확인한다. 되돌리기 기준 = 직전 게시본 `2026.09.30-2238`(CLI 1.1.25) — 코드와 pin 을 함께.

## 사전 검토 — 1.1.25 → 1.1.26 (2026-09-28, 설치 전)

> [!NOTE]
> **판정: 우리 앱 기준 기능 변경 없음 · 보안(설치 검증) 개선.** pin 은 아직 `1.1.25` 그대로다.
> 올리려면 위 "버전 올리는 절차" 그대로 스모크를 거친다(서두를 이유는 없다).

- 배포: npm `1.1.26` 2026-09-18 (빌드 `69f3a33c`). GitHub 릴리스 본문은 여전히 비어 있다.
- `MODELS.md`·`README.md`(태그 v1.1.25 ↔ v1.1.26): **완전히 동일** → 모델·파라미터 스키마 변화 없음.
- linux_amd64 바이너리의 전체 `--help` 트리(모든 하위 명령 재귀) diff: **`website secrets set` 1곳만** 바뀜.
  - `--value <값>` 플래그 **삭제** → 숨김 대화형 입력 또는 `--value-stdin`(stdin, 최대 1 MiB) 으로 대체.
  - 우리 코드·graft 카드 어디에도 `website` 명령 호출이 없다 → **영향 없음**.
- 바이너리 내 `json:"..."` 태그·플래그 문자열 집합: 동일 → 출력 JSON 필드 개명 징후 없음.
- `version` 출력 형식 동일(`higgsfield <ver> (<commit>) built <time>`) → `update_cli.bat` 파싱 영향 없음.
- npm 래퍼: `install.js` 가 받은 아카이브의 **SHA-256 을 패키지 내 `checksums.json` 과 대조**하고
  불일치·누락 시 설치를 거부한다(`checksums.js` 추가). 다운로드는 임시 staging 폴더 경유.
  → 공급망 보안 개선. 프록시/미러로 아카이브가 바뀌는 환경이면 설치가 **실패**할 수 있다는 점만 유의.
- 한계: 무료 계약 스모크(`tools/hf_cli_contract_smoke.py`)·실생성은 아직 돌리지 않았다(로그인 필요).
  서버 응답 형식은 CLI 버전이 아니라 서버 쪽에서도 바뀔 수 있으므로 bump 시 스모크로 확정한다.

## 최근 검증 — 1.1.24 → 1.1.25 (2026-09-16)

- 공식 태그별 MODELS.md/README.md 비교 후 후보를 별도 npm prefix에 설치했다.
  전역 CLI·실사용 설치본은 바꾸지 않았다. 실제 후보 빌드는 `b56caad0`이다.
- 무료 계약 스모크 **34 PASS / WARN·FAIL 0**, 추가 읽기 전용 **29 PASS**.
  앱이 허용하는 이미지 5종·영상 3종의 구/신 CLI 파라미터 스키마가 같고, 무료 비용 견적,
  Seedance 참조 플래그, 5개 워크스페이스 거래 형태, 생성 목록·단건, 전역 선택 불변을 확인했다.
- 과금 공간 고정은 기존 mock 단위 검사만으로 완료 처리하지 않았다. 모의 gateway 재지정이
  구/신 CLI 모두에서 적용되지 않아 외부 거절 프록시가 사전 모델 조회를 차단했고, 그 격리
  검사에서는 create를 실행하지 않았다. 이것은 새 버전 회귀의 증거가 아니다.
- 이후 Jay가 **R&D 최대 1크레딧, 이미지 1장**을 명시 승인했다. 별도 config의 기본 공간을
  R&D와 다르게 두고 `workspace status`로 확인한 뒤, 자식 환경의 `HIGGSFIELD_WORKSPACE_ID`
  로 R&D를 지정했다. 동일 파라미터의 견적 1크레딧 확인 후 `nano_banana_2_lite` 생성 **1회만**
  실행했다. 정상 완료/결과 URL, R&D **-1크레딧·새 거래 1건**, 다른 공간 잔액·거래 변화 0,
  원래 전역 선택 유지까지 확인했다. 재시도·추가 생성·원본 다운로드는 하지 않았다.
- pin 1.1.25 상태에서 백엔드 **2,660 passed / 1 skipped / 800 subtests passed**,
  프런트 **143파일·1,207 passed**, 구조 검사·타입 검사·빌드 통과.
  기존 Windows 심볼릭 링크 권한 제외와 act/큰 번들 경고는 남는다.
- 제품 변경은 pin 한 줄이며 DB·인증·계정·워크스페이스 정책 변경은 없다.
  위 유료 실측은 이미지 1종·공간 1개 사례다. 모든 영상 모델의 실제 생성까지 입증한 것은 아니다.
- Claude Opus 독립 최종 리뷰: 차단 결함 0건, 과금 공간 고정 우려 해소로 판정했다.
  고정 릴리즈 폴더 clean/원격 일치, 완성 ZIP의 실제 CLI 버전 확인, NAS 해시 검증 후
  latest 마지막 게시를 조건으로 승인했다. 이는 운영 서버 적용 완료 판정과는 구분한다.

### 다음 pin 변경 때 함께 확인할 경계

기본 스모크에 더해 실사용 모델 전체, `account transactions`의 호출별 workspace 환경,
기존 전역 선택 보존, 실제 create의 workspace 고정을 재확인한다. 조회 계약만 통과한 것을
실과금 검증으로 기록하지 않는다. 유료 검사는 위 5단계처럼 매번 별도 승인을 받아야 한다.
실제 계정·거래·결과 URL이 담긴 원문은 로그/문서에 복사하지 않고 판정과 변화량만 남긴다.

### 당시 배포·복귀 주의(2026-09-16 기록)

아래 1.1.25·직전 배포 버전은 당시 검증·복귀 판단의 기록이며 현재 배포 지시가 아니다.
새 업그레이드는 이 문서 앞의 절차와 [`hf_cli_version.txt`](../hf_cli_version.txt)의 승인된 pin을 따르고,
현재 제작·공개·복귀 절차는 [release/README.md](../release/README.md)를 확인한다.

- 서버와 작업자 PC를 같은 배포본으로 맞추고 에이전트를 재시작한다. CLI 버전은 에이전트
  프로세스 수명 동안 캐시되며, 서버/PC pin이 다르면 런처의 `cli-check`가 생성을 끌 수 있다.
- 작업자에는 `update_release.bat`로 코드와 CLI를 함께 교체한다. 서버의 `update_git.bat`는
  CLI 전역 설치를 바꾸지 않는다. 공유 서버 자체는 생성 CLI 실행 주체가 아니다.
- 릴리즈는 검증한 후보 prefix를 `-HiggsfieldRoot`로 지정해 고정 릴리즈 폴더에서 만들고,
  ZIP pin·npm manifest뿐 아니라 번들 `hf.exe version`도 1.1.25인지 확인한 뒤 그 ZIP을 게시한다.
- 직전 정상 배포는 `2026.09.16-1129`(main `352f59ac`, CLI 1.1.24)다. 복귀가 필요하면
  서버와 PC의 코드/pin을 함께 맞추는 별도 복귀 계획을 승인받는다. CLI만 단독으로 내리지 않는다.
- 서버 적용 전 운영 DB 백업 세트와 진행 중 작업이 없는지 확인한다. 적용 후 첫 실사용 생성의
  정상 완료·과금 공간을 확인하며, 이번 실측에 포함되지 않은 영상 생성도 첫 사용 때 확인한다.
