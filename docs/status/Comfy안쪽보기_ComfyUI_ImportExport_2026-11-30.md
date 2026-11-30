---
status: draft
updated: 2026-11-30
---

# Comfy 안쪽 보기 — ComfyUI Import(이름 바꿈)·ComfyUI Export(새로) (설계·작업 기록, 2026-11-30)

owner: Codex(구현 `01a22aee`, gpt-6.1-sol·high·workspace-write) · reviewer: 설계·합의·구현에 안 낀 Claude 독립 세션 · status: 완료(dev 통합 `e4264701..a2ca339e`, 리뷰 `13291982` PASS · 합의 VIBE-AGREE `4e7248f6` 5차 — 위 줄 정리 반영, 4차 `d04d45ef` — Claude `260ac607`·Codex `01a22ad2`) · 작업실 = `D:\ClaudeCode\work\comfy-io`(브랜치 `codex/comfy-io`, 시작 = 이름 바꾸기 후보 `c242623a`) · 선행 = [Ref·Text 이름 바꾸기](Comfy안쪽보기_RefText이름_2026-11-30.md)(Export 에 이름이 들어감) · 요청 = 세션 46356923 이 전한 Jay 말 "설정 내보내기가 아니고 ComfyUI Export 로 해서 그걸 누르면 컨피 api 나가듯이 저장할 수 있게 … ComfyUI 배치 가져오기도 ComfyUI Import 로 이름 변경"(앞 요청: "내가 설정한 값들(ref, text, 옵션값 등등)이 저장되어서 파일을 만들고 그걸 다른 사람이 comfy 노드에 넣으면 똑같이 값이 들어간 걸로 불러올 수 있게") → 시안 v2(`46356923…/scratchpad/comfy-input-mock/comfy-import-export-v2.png`·`export2.html`) 본 뒤 "둘 다 이번에". 같은 폴더 `comfy-settings-export.png`(확인 창·그림 묶기)는 버린 시안.

## 시안 v2 에서 정한 것 (Jay 확인, 재질문 안 함)
1. 안쪽 위 줄: "ComfyUI 배치 가져오기" → **"ComfyUI Import"**(하는 일 그대로: 배치 파일 = 노드 자리, API 파일 = 워크플로 교체 — `ComfyInsideView.tsx:563`·`SceneBoard.tsx:1937 applyComfyApi`). ~~순서 Import → 자동 배치 → Export~~ → **11-30 Jay 위 줄 정리(아래)로 바뀜: 오른쪽 끝 Import → "ComfyUI Export"(새로) → 자동 배치 아이콘**. 밖 Comfy 카드 ⋯ 메뉴에도 같은 ComfyUI Export.
2. **Export** = ComfyUI 의 Export (API) 와 같은 흐름: 파일 이름만 묻고(기본 = 카드 이름, Enter 저장·Esc 취소) 바로 `<이름>.json` 다운로드. 고르는 창 없음.
3. **파일 안**: ComfyUI 가 그대로 여는 API 모양 워크플로 + 옵션값·Text 글을 지금 값으로 채워 넣음(실행 때 쓰는 값과 같은 기준, 밖에서 이은 글이면 그 글자) + MV Hub 정보(v3 Ref/Text 노드·이름·이은 칸·노드 자리·노출 칸 등)를 ComfyUI 가 무시하는 자리에(노드 `_meta` 안). Ref 그림은 안 담음. 실행 결과·크레딧·팀 키·계정·상태값 안 담음.
4. **Import**(카드에 놓기·Import 단추, 빈 캔버스 놓기가 지금 되면 그것도): MV Hub 정보가 있으면 워크플로 교체와 함께 Ref/Text 노드·이름·노드 자리까지 되살림, 되돌리기 한 번. Ref 점은 이름만(그림은 받은 사람이 이음). 알림 예 "ComfyUI 파일을 넣었습니다 · 옵션 6 · 입력 3 · Ref 그림 2개를 이어 주세요".

## 지켜야 할 것 (요청 원문 요지)
- **신뢰 경계**: 남이 준 파일. MV Hub 정보는 엄격히 검사(`comfyInputNodesError` 수준 이상)하고, 틀리면 버리고 보통 API 파일로만 넣으며 알림. 더 새 판 형식 표시면 "새 판 MV Hub 설정 — 업데이트 뒤" 류 알림. 파일이 실행 전 검사(Cloud/로컬·노드 정보·옛 판 차단)를 건너뛰는 길 없음.
- 카드에 저장하는 content 에는 MV Hub 정보를 남기지 않음(실행 때 ComfyUI 로 안 나가게) — 넣을 때 떼어 cfg 로.
- ComfyUI 호환은 1차 근거(원 저장소·이 PC 원본 코드)로: 프런트의 API 파일 열기와 서버 프롬프트 검사가 그 자리를 무시하는지. 이 PC ComfyUI 는 지금 꺼져 있음 → 열기 실측은 못 함(기록).
- 옛 판: 0534(a82fa6c9)·1329(fb91aaa2)에 이 파일을 넣으면 보통 API 파일로 들어가는지(`/parse` 가 그 자리 때문에 거절·오작동하지 않는지) 코드·시험으로.
- 비밀값: 워크플로 content 안의 키류 칸 처리를 설계에서 정함(팀 키는 원래 content 밖).
- 단추 이름은 영어 그대로("ComfyUI Import"·"ComfyUI Export"), 나머지 안내는 한국어·내부 용어 금지·"..." 금지.

## 이 PC 의 ComfyUI 원본(1차 근거 후보)
- 서버 `D:\ComfyUI_NextSept\ComfyUI-Easy-Install\ComfyUI`(`comfyui_version.py` 0.38.0, `execution.py`·`server.py`) · 프런트 `D:\ComfyUI_NextSept\ComfyUI-Easy-Install\python_embeded\Lib\site-packages\comfyui_frontend_package`(1.53.6, 빌드된 JS) · 데스크톱 판 `C:\Users\FX-PC06\AppData\Local\Programs\ComfyUI\resources\ComfyUI`(0.3.76). 8188·8000 꺼짐(11-30 확인).

## 설계 초안 (Codex 확정 전)
- **Export 파일 = 실행과 같은 사본 + MV Hub 정보**: content 를 복사해 (1) 실행 준비가 쓰는 값(`paramValues` + 밖에서 이은 글 `driveTextParams`, 실제 `node|field`)을 각 칸에 넣고 (2) 끊은 선(cutLinks)은 실행 사본처럼 끊어 둠(ComfyUI 에서 열면 MV Hub 가 실행하는 그래프와 같게) (3) 첫 노드(가장 작은 id)의 `_meta.mvhub` 에 `{v: 1, inputBindingVersion: 3, inputNodes(id·kind·x·y·label), inputNodeOf, inputRoles, paramExposed, insideLayout(노드 자리)}` 만. Ref 그림·자산 경로·실행 상태·결과·크레딧·계정·키는 넣지 않음. 옛 v1·v2 카드는 파생 기본 노드(Ref 1·Text k)로 v3 모양을 만들어 넣되 **카드 자체는 바꾸지 않음**(내보내기는 읽기).
- **비밀값·PC 경로**: content 안 키류 칸·PC 경로는 기존 공개 사본 규칙(D-3 `comfy_public_params`·프런트 공개 사본, 씬 [Export] 와 같은 J1=A)을 재사용해 가림 — 받은 사람에게 키·내 PC 경로가 새지 않게(이 결정은 Codex 확정에서 정함).
- **파일 이름**: 기본 = 카드 이름(없으면 워크플로 이름), Windows 금지 글자·끝 점/공백 정리, `.json` 하나만. 이름 입력 창은 시안 v2 그대로(Enter 저장·Esc 취소).
- **Import 판정**: 기존 `applyComfyApi` 가 배치 파일/API 파일을 가르는 흐름 그대로 + API 파일에 `_meta.mvhub` 가 있으면 엄격 검사 — 버전(1 만, 더 크면 '새 판' 알림 뒤 보통 API 로) · 모양(허용 칸만, 크기 상한) · inputNodes(`comfyInputNodesError` 와 같은 검사 + label 규칙) · inputRoles·inputNodeOf 의 칸이 이 워크플로에 실제로 있는지 · paramExposed 칸이 실제로 있는지 · insideLayout 정리. 하나라도 틀리면 MV Hub 정보를 통째로 버리고 보통 API 파일로 + 알림.
- **Import 반영**: content 에서 `_meta.mvhub` 를 뗀 뒤(다른 `_meta`·칸은 그대로) 워크플로 교체 + cfg(v3 노드·소속·역할·노출·자리)를 **한 명령**(Undo 한 번). 밖 선·Ref 그림은 만들지 않음(Ref 점은 이름만). 노출 칸 값은 파일의 칸 값을 그대로 씀. 알림 = 옵션 수·입력 수·이어야 할 Ref 수.
- **실행 검사**: 넣은 카드는 보통 카드와 똑같이 `/parse`·노드 정보·Cloud/로컬·옛 판 차단·실행 전 재확인을 거침(우회 경로 없음).
- **옛 판(0534·1329)**: MV Hub 정보는 노드 `_meta` 안이라 그 판의 `/parse`·카드 저장은 보통 API 파일로 다룸(정적 확인 + 고정 사본 시험).
- **하지 않는 것**: Ref 그림 묶기 · 담을 것 고르는 창 · 배치(UI) 형식 내보내기 · 백엔드 변경(필요하면 Codex 확정에서 판단) · 씬 파일 버전 변경.

## Codex 설계 확정 반영 (11-30, `01a22ad2-b01f-7831-b56c-7947609406c6` · gpt-6.1-sol·high·read-only = **고쳐서 확정, 큰 일**) — 위 초안보다 우선
1. **ComfyUI 호환(1차 근거, 이 PC 원본)**: 프런트 API 판정은 최상위 항목의 `class_type`·`inputs` 만 봄(`comfyui_frontend_package/static/assets/settingStore-DDHzGrHr.js:196`, 소스맵 `src/scripts/app.ts:2256-2270`) · API 파일 열기는 `_meta.title`·`inputs` 로 그래프를 새로 만들어 `_meta.mvhub` 는 무시(보존 안 함, `app.ts:2306-2425`) · 서버 `validate_prompt`(`execution.py:1138`, 입력 검사 `:870`)·접수(`server.py:1096·1139`)는 `mvhub` 를 해석·제거하지 않음. → **실제 노드 하나의 기존 `_meta` 에 `mvhub` 만 추가**(title 등 보존), 최상위 항목 금지, 운반 노드는 결정적 순서(큰 숫자 id 를 Number 로 바꾸지 않음), **ComfyUI 에서 열고 다시 저장한 파일까지 MV Hub 설정이 살아남는다고 약속하지 않음**, `_meta` 를 비밀 보관 자리로 쓰지 않음. ComfyUI 꺼져 있어 실제 열기 실측 미확인(정적 근거만).
2. **옛 판 0534·1329**: `/parse`·파서는 `_meta` 에서 title 만 읽고 옵션은 `inputs` 만(0534 `comfy_workflow.py:341·429`, 1329 `:139·224`) · 카드 교체는 content 문자열 그대로 · 저장은 문자열 보존 → 보통 API 파일로 다룸, 실행 요청엔 운반 노드가 남으면 `_meta.mvhub` 도 섞여 나감(ComfyUI 는 무시). Codex 가 두 사본의 순수 `comfy_workflow.py` 를 직접 불러 envelope 전후 `detect_slots`·`param_candidates`·입력 객체·JSON 왕복 4개 같음 확인(통합 시험 대신 아님) → 각 고정 사본에 **새 시험 파일만** 추가해 확정.
3. **Export 값 = 실행 기준**: 프런트 값 수집(Text 연결이 저장값보다 우선·빈 연결 글도 빈 값·해석 못 하는 Text 연결 거절 등)을 `sceneComfyInputs` 에서 실행과 **함께 쓰는 값 수집 부분만** 분리(Ref 미연결은 Export 에서 허용) → `comfyRunContent` 로 cut 적용한 문자열 + 수집값을 **작은 백엔드 Export API** 에 보냄 → 서버는 일반 실행이면 `_inject_params`, bound 면 `_prepare_bound_workflow` 를 그대로(정수/FLOAT·동적 분기·비활성 칸) — **업로드·미디어 주입·잡 생성·/prompt 호출 0** → 숫자 보존 content 문자열로 응답 → 프런트가 공개 사본 처리 뒤 envelope. **cutLinks 는 사본에 적용**(끊은 Text 칸은 지금 글로, 끊은 Ref 칸은 비움, 원본·cut 목록은 envelope 에 안 넣음 → Import 뒤 '끊기 전 선 되살리기' 없음, Import Undo 는 됨) · seed 는 지금 숫자(무작위화 안 함) · 옛 v1·v2 는 `upgradeComfyInputNodes` 의 사본 후보·같음 확인만 재사용(카드·선·저장·Undo 불변, 근거 없으면 안내·다운로드 0).
4. **비밀값·PC 경로**: J1=A 공개 사본 규칙 재사용(`publicComfyConfig` `comfyWorkflow.ts:192`, 백엔드 `comfy_public_params.py:58`) — 알려진 파일 입력·정확한 비밀 칸 이름 가림, 일반 프롬프트·URL·배선 보존, 모든 문자열에 경로 정규식 적용 안 함, 분류 근거가 없어 content 가 비면 **Export 중단(빈 파일 0)**, envelope 넣기·떼기는 숫자 보존 편집기(`comfyWorkflow.ts:141`, 전체 JSON.parse→stringify 왕복 금지) · **envelope 에 `comfyPublic`(가린 칸 목록·보충 필요 표시, 값·비밀 없음)** 을 넣어 Import 뒤 실행 전 검사가 작동 · '같은 값' 보장 범위 = 일반 옵션·지금 Text·입력 노드·이름·배치(Ref 파일·비밀·알려진 파일 위치 제외), 저장 알림에 가림 여부·다시 넣을 입력 수.
5. **Import 신뢰 경계**: envelope 허용 칸 = `v`·`inputBindingVersion`·`inputNodes`·`inputNodeOf`·`inputRoles`·`paramExposed`·`insideLayout`·선택 `comfyPublic` 만 · 전체 노드에서 최대 하나·256 KiB 이하·깊이 8 이하 · `v===1`·`inputBindingVersion===3`(더 큰 정수 v = '새 판 MV Hub 설정 — 업데이트 뒤' 안내 후 보통 API) · 입력 노드 종류별 ≤32·id `^[A-Za-z0-9_-]{1,32}$` 중복 없음·유한 좌표 |값|≤1,000,000 · label 생략 또는 trim 1~20 코드 포인트(틀리면 envelope 통째 폐기 — 저장된 씬의 관대한 label 정책과 별개) · 역할·소속 열쇠 집합 일치·존재하는 주인·ref↔multimodal·text↔prompt · 목적 칸은 실제 워크플로 노드·실제 입력 정의(`resolveComfyInputs`·`comfyCutGraph` 기준, own key 만 보지 않음)에 있고 역할에 맞는 종류, 정의가 필요한데 확인 못 하면 설정 복원 포기·안내 · 노출 칸 중복 없음·≤10,000·실제 편집 가능·역할 칸과 안 겹침 · 배치는 기존 검사(≤2,000노드·500그룹·크기/좌표 상한) · plain object·own property 만, `__proto__`·`constructor`·`prototype` 거절, 허용 목록으로 새 객체 · 틀리면 일부만 살리지 않고 **통째 폐기** · 성공·실패·새 판 상관없이 **모든 `_meta.mvhub` 를 content 에서 제거**(다른 `_meta` 보존) · `insideLayout.contentKey` 는 최종 content 로 다시 계산 · `params`·`paramValues` 는 파일 값을 받지 않고 워크플로 값·`/parse` 후보·노드 정의로 재구성.
6. **Import 반영 = 새 명령 `importComfyWorkflow` 하나**(기존 `replaceComfyWorkflow` 는 같은 content 면 조기 종료·다른 content 면 노드·배치를 비워 같은 워크플로의 다른 설정을 놓침) — content·cfg·입력 연결 처리를 한 기록에, 대상 카드로 들어오던 Ref/Text 연결은 같은 Undo 안에서 해제(소스 카드·SET·출력 연결은 그대로) · 순번 규칙 그대로(읽기 전 seq·성공 commit 뒤에만 `applied`·뒤 실패 시 앞 유효 요청 유지·`layoutApplied` 는 API 교체를 안 취소·`expectedContent` 는 배치 적용에만·씬/계정/연결 변경 검사 그대로).
7. **범위 정정**: 빈 캔버스에 놓아 Comfy 카드를 만드는 기능은 지금 없음(JSON 은 씬 파일로 분류, `sceneInteractions.ts:178`·`useSceneClipboardDrop.ts:358`) → 이번 범위 = 카드 놓기·안쪽 Import 단추 · 카드 ⋯ 메뉴는 지금 없음(`cardMenu` 는 생성 결과 팝업) → **ComfyUI Export 하나를 담은 ⋯ 메뉴를 새로** · 기존 API 단추 이름은 그대로 · 다운로드는 기존 `downloadText`(`download.ts:287`) · 파일 이름은 Windows 금지 글자·제어문자·끝 점/공백·예약 이름 정리 후 `.json` 한 번.
8. **기존 시험 충돌 표**(원문 Codex 답 6절): Import 문구 = `comfyInsideView.test.tsx:1924·1957` 단추 이름만 · 일반 API 교체(`canvasComfyCommands.test.tsx:81·954·1056`)·순번(`comfyLoadOrder.test.tsx:326·367·415·527·598`)·배치/API 경쟁(`comfyInsideView.test.tsx:1486·1504`)·공개 사본(`comfyPublicWorkflow.test.tsx:168·174`)·로딩 중 실행(`comfyRunWhileLoading.test.tsx:62·76`) 기대는 그대로, 새 사례만 추가.

## 11-30 Jay 위 줄 정리 (세션 46356923 전달, 재질문 안 함)

Jay 말(그대로): "이미지1에서 맨 우측 밖으로 버튼 없앤다. comfyui import,export 버튼들은 없어진 밖으로 있는곳에 위치한다. 자동배치는 필요한가? 이미지3번도 필요없으면 없애도 된다." → 시안 A안 → "a안으로 하되 자동배치가 물음표위치에 있고 물음표는 없앤다. 자동배치 아이콘을 다른걸로 변경한 시안 다시 보여줘" → "① 노드 이음". 최종 시안 = 세션 46356923 스크래치 `comfy-input-mock\comfy-toolbar-v2.png`(HTML `toolbar2.html` 에 ① SVG). 앞 시안의 ? 단추·⟲ 아이콘은 버린 안.

- 왼쪽 = 경로만 · 안내 글 줄 없앰 · ? 단추 만들지 않음 · '↑ 밖으로' 단추와 U 표시 없앰(U 키·왼쪽 경로 누르기로 나가기 그대로) · 오른쪽 끝 = [ComfyUI Import] [ComfyUI Export] [자동 배치 아이콘 ①] · 자동 배치 하는 일·흐림 규칙 그대로 · Backspace 그대로(Jay 앞선 결정).
- 알아 둘 것(시안에 적힌 대로): 안내 줄이 없어지면 '빈 곳 끌기 = 범위 선택 · 가운데 단추 = 화면 이동 · U = 밖으로' 사용법은 화면에 안 보임(키 동작은 그대로) — Jay 가 시안에서 확인하고 고름.
- 계약 io-ui 를 이 결정으로 고침(계약 SHA 가 바뀌어 양측 재합의).

```vibe-intent
{
  "schema": 1,
  "id": "comfy-io-2026-11-30",
  "root": "D:/ClaudeCode/MV-hub-S-dev",
  "owner": {"host": "codex", "session": "01a22aee-1370-73a2-9650-c0e31591a8ee"},
  "risk": {"level": "major", "reason": "남이 준 파일을 카드 설정으로 되살리는 신뢰 경계(외부 입력 검사)·공유 파일 형식·실행 값 재현(백엔드 보정 재사용 Export API 추가)·공개 가림·카드와 선의 원자적 교체가 함께 바뀐다(DB·실행 프로토콜·씬 파일 버전 변경 없음)"},
  "goal": "Comfy 카드 안쪽 위 줄의 'ComfyUI 배치 가져오기'를 'ComfyUI Import'(하는 일 그대로)로 바꾸고, 'ComfyUI Export'를 안쪽 위 줄(Import → 자동 배치 → Export 순)과 밖 카드의 새 ⋯ 메뉴에 더한다. Export 는 파일 이름만 묻고(기본 = 카드 이름, Enter 저장·Esc 취소) ComfyUI 가 그대로 여는 API 모양 `<이름>.json` 을 바로 내려받는다 — 실행과 같은 기준으로 옵션값·Text 글을 채우고(백엔드의 기존 보정을 재사용하는 작은 Export API, 업로드·실행 없음) 끊은 선을 사본에 적용하고 기존 공개 사본 규칙으로 비밀·알려진 파일 입력을 가린 뒤, 실제 노드 하나의 `_meta.mvhub` 에 MV Hub 정보(v3 Ref/Text 노드·이름·이은 칸·역할·노출 칸·노드 자리·가림 표시)를 담는다(Ref 그림·결과·크레딧·키·계정·상태값 없음). Import(카드에 놓기·Import 단추)는 envelope 를 엄격히 검사해 맞으면 워크플로와 함께 Ref/Text 노드·이름·자리·노출을 한 명령(Undo 한 번)으로 되살리고 Ref 그림은 받은 사람이 잇게 하며, 틀리거나 새 판이면 통째로 버리고 보통 API 파일로 넣고 알리며, 어떤 경우에도 카드 content 에는 `_meta.mvhub` 를 남기지 않는다. 넣은 카드는 보통 카드와 같은 실행 전 검사를 거친다. 옛 판(0534·1329)은 이 파일을 보통 API 파일로 다룬다(고정 사본 시험). 빈 캔버스 놓기·Ref 그림 묶기·담을 것 고르는 창·배치(UI) 형식 내보내기·DB/실행 프로토콜/씬 파일 버전 변경은 하지 않는다. (Jay 11-30 시안 v2 · 세션 46356923 요청 · Codex 01a22ad2 확정)",
  "touched_paths": [
    "frontend/src/lib/comfyImportExport.ts",
    "frontend/src/lib/comfyWorkflow.ts",
    "frontend/src/lib/sceneComfyInputs.ts",
    "frontend/src/lib/comfyApi.ts",
    "frontend/src/lib/i18n.ts",
    "frontend/src/features/canvas/comfyCommands.ts",
    "frontend/src/features/canvas/useCanvasSession.ts",
    "frontend/src/components/scene/SceneBoard.tsx",
    "frontend/src/components/scene/ComfyInsideView.tsx",
    "frontend/src/components/scene/cards/ComfyCard.tsx",
    "frontend/src/components/scene/SceneComfyModal.tsx",
    "frontend/src/styles/scene.css",
    "frontend/src/styles/comfy-inside.css",
    "backend/app/routers/comfy.py",
    "backend/tests/test_comfy_export.py",
    "backend/tests/test_comfy_router.py",
    "frontend/tests/comfyImportExport.test.ts",
    "frontend/tests/comfyImportExportUi.test.tsx",
    "frontend/tests/comfyInsideView.test.tsx",
    "frontend/tests/canvasComfyCommands.test.tsx",
    "frontend/tests/comfyLoadOrder.test.tsx",
    "frontend/tests/comfyPublicWorkflow.test.tsx",
    "frontend/tests/sceneComfyInputs.test.ts",
    "frontend/tests/sceneComfyExecutor.test.ts",
    "frontend/tests/sceneComfyBindings.test.ts",
    "frontend/tests/setComfyCardFit.test.tsx",
    "frontend/tests/comfyCardIdleMini.test.tsx",
    "frontend/tests/comfyRunWhileLoading.test.tsx",
    "frontend/tests/scenes.test.ts",
    "docs/CODE_MAP.md",
    "docs/CANVAS_SCENE_STORAGE.md",
    "docs/inventory/endpoints.md"
  ],
  "criteria": [
    {"id": "io-format", "success": "Export 파일 최상위는 실제 API 노드만이고, 실제 노드 하나(결정적 순서)의 기존 _meta 에 mvhub 하나만 더해지며 title 등 다른 _meta 는 보존, 큰 정수·숫자 모양이 바뀌지 않고(숫자 보존 편집기), Export 가 카드·선·저장·Undo 를 바꾸지 않는다 · Export 는 content 에 이미 있던 `_meta.mvhub`(옛 판이 저장한 씬 등)를 모두 뗀 뒤 하나만 넣는다 · 카드 content 를 바꾸는 모든 명령 입구(importComfyWorkflow·replaceComfyWorkflow·saveComfyConfig — [P] 창 파일 넣기 포함)가 `_meta.mvhub` 를 떼어 카드 content 에 남지 않고, 그 명령들의 '같은 content 인가' 판정은 양쪽 모두 `_meta.mvhub` 를 뗀 값으로 비교한다(mvhub 만 다르면 같은 워크플로 — content 만 뗀 값으로 갱신하고 역할·노드·값·배치·끊은 선·가림 표시 초기화 0, 옛 판 저장 씬에서 아무것도 안 바꾸고 [P] 저장해도 설정 그대로 — 이것은 일반 교체·[P] 저장의 규칙이고, **유효한 envelope 의 importComfyWorkflow 는 content 가 같아도 받은 설정을 적용**(io-atomic)) · mvhub 만 떼어 content 해시가 바뀌면 **기존 content 에 유효했던 insideLayout 은 좌표를 보존하고 contentKey 만 최종 content 기준으로 갱신**(원래 contentKey 가 안 맞던 배치를 유효하게 만들지 않음) · 파일 이름은 기본 = 카드 이름, Windows 금지 글자·제어문자·끝 점/공백·예약 이름 정리, .json 한 번. 확인: frontend tests/comfyImportExport.test.ts 파일 전체 통과", "failure": "최상위 가짜 노드, 숫자 변형, 원본 카드 변경, 잘못된 파일 이름", "required": true, "verification": ["79ddeca5c168498d810e1dd079e376ef"]},
    {"id": "io-values", "success": "Export 의 옵션값·Text 는 실행 준비와 같은 값 수집(Text 연결이 저장값보다 우선·빈 연결 글도 빈 값·해석 못 하는 Text 연결은 Export 거절)과 백엔드 기존 보정(_inject_params / bound 면 _prepare_bound_workflow — 정수/FLOAT·동적 분기·비활성 칸)을 거친 결과와 같고, seed 는 지금 숫자(무작위화 없음), Ref 미연결은 허용 · 백엔드 Export API 는 업로드·미디어 주입·잡 생성·/prompt 호출이 0이고, 바깥 통신은 기존 object_info 조회(캐시·A 단계 팀 키 규칙 그대로)뿐이며, DB·실행 기록·텔레메트리 쓰기 0, 요청 크기 상한은 기존 /parse·/run 과 같고, 오류 응답에 예외 문자열·본문을 넣지 않는다 · 응답은 숫자 보존 content 문자열과 그 content 의 신뢰할 수 있는 노드 정의를 함께 돌려주고, 프런트 공개 사본 처리는 그 정의를 정규화된 content 에 연결해 쓴다(정규화 전 캐시만 찾아 정상 동적 입력을 분류 실패로 막지 않음) · 계정·허브가 바뀐 뒤 온 늦은 응답은 캐시 반영·다운로드 모두 거절 · Export API 가 실패하면 다운로드 0·이유 안내로 끝나고 프런트가 자기 값으로 대신 채워 내려받는 길이 없다 · 옛 v1·v2 카드는 사본 후보·같음 확인만 하고 카드·선·저장·Undo 불변(근거 없으면 안내·다운로드 0). 확인: frontend tests/comfyImportExport.test.ts·tests/sceneComfyInputs.test.ts·tests/sceneComfyExecutor.test.ts·tests/sceneComfyBindings.test.ts 파일 전체 통과 + backend tests/test_comfy_export.py·tests/test_comfy_router.py 파일 전체 통과", "failure": "저장값이 연결 글보다 우선, 정수/FLOAT 불일치, 비활성 값 재삽입, seed 무작위화, Export 가 업로드·잡·prompt·DB 쓰기를 함, 실패인데 프런트 값으로 대신 내려받음, 늦은 응답 반영, 예외 문자열 노출, Export 만으로 영속 전환", "required": true, "verification": ["6a6d39630c77490dab5473ad11fd01d6", "cf96965262324b3cbc95a939b2e3818e"]},
    {"id": "io-cuts", "success": "끊은 선은 Export 사본에 적용(끊은 Text 칸은 지금 글, 끊은 Ref 칸은 비움)되어 ComfyUI 에서 열면 MV Hub 실행 그래프와 배선이 같고, Ref 그림·자산 경로·원본 content·cut 목록은 파일에 없다. 확인: frontend tests/comfyImportExport.test.ts 파일 전체 통과 + backend tests/test_comfy_export.py 파일 전체 통과", "failure": "원래 선 부활, Text 누락, Ref 경로 포함", "required": true, "verification": ["5a87d9d52a574437bc23d352428a64f7", "71b512efff6e4d72b8bffc5e3b2f90ae"]},
    {"id": "io-public", "success": "Export 는 기존 공개 사본 규칙(publicComfyConfig·comfy_public_params, 씬 Export J1=A 와 같음)으로 알려진 파일 입력·비밀 칸을 가리고 일반 프롬프트·URL·배선은 보존하며, 분류 근거가 없어 content 가 비면 다운로드 0, envelope 의 comfyPublic(가린 칸·보충 필요 표시, 값·비밀 없음)이 Import 뒤 cfg 로 돌아와 실행 전 검사가 막고, 저장 알림에 가림 여부·다시 넣을 입력 수가 있다 · 팀 키·계정·결과·크레딧·상태값은 파일에 없다. 확인: frontend tests/comfyImportExport.test.ts·tests/comfyPublicWorkflow.test.tsx·tests/scenes.test.ts 파일 전체 통과", "failure": "비밀·내 PC 파일 경로 노출, 가림 표시 유실로 가린 칸 그대로 실행, 빈 API 파일 저장", "required": true, "verification": ["9671dbb0e4824462864760c436fbac42"]},
    {"id": "io-trust", "success": "Import 는 envelope 를 반영 5 항목대로 엄격 검사하고(허용 칸만·하나·256 KiB·깊이 8·버전·노드 id/kind/좌표/상한·label·역할↔소속·실제 입력 정의 기준 목적 칸·노출 칸·배치·__proto__/constructor/prototype 거절·허용 목록 새 객체), 하나라도 틀리면 통째로 버리고 보통 API 파일로 넣으며 안내, 더 큰 v 면 '새 판 MV Hub 설정 — 업데이트 뒤' 안내 후 보통 API, 기본 API 자체가 틀리면 카드 변경 0 · 성공·실패·새 판 모두 카드 content 에 _meta.mvhub 0(다른 _meta 보존), params·paramValues 는 파일 값을 받지 않고 재구성, insideLayout.contentKey 는 최종 content 로 다시 계산, envelope 의 comfyPublic 은 cleanComfyPublic 으로 정리하고 redacted_slots 가 최종 content 에 실제로 있는 칸인지 확인 · 넣은 카드는 보통 카드와 같은 /parse·노드 정보·Cloud/로컬·옛 판 차단·실행 전 재확인을 거친다. 확인: frontend tests/comfyImportExport.test.ts·tests/comfyImportExportUi.test.tsx 파일 전체 통과", "failure": "틀린 envelope 일부 수용, 프로토타입 오염, content 에 mvhub 남음, 파일 값으로 params 주입, 실행 전 검사 우회", "required": true, "verification": ["c169d1a455f64c6898c09872f93f16fb"]},
    {"id": "io-atomic", "success": "envelope 가 맞는 Import 는 같은 content·다른 content 모두 새 명령 importComfyWorkflow 한 번 = 저장 한 번·Undo 한 번·Redo 한 번으로 content·cfg(v3 노드·이름·소속·역할·노출·자리·comfyPublic)를 되살리고, 대상 카드로 들어오던 Ref/Text 연결은 같은 기록에서 해제(소스 카드·SET·출력 연결 그대로)해 옛 선이 새 노드에 우연히 붙지 않는다 · 알림 = 'ComfyUI 파일을 넣었습니다 · 옵션 N · 입력 M · Ref 그림 K개를 이어 주세요' 꼴. 확인: frontend tests/canvasComfyCommands.test.tsx·tests/comfyImportExportUi.test.tsx 파일 전체 통과", "failure": "같은 content 에서 설정 누락, 기록 두 번, 옛 Ref 선이 새 노드에 붙음", "required": true, "verification": ["332299edff324bae90ee8258b93bdcbd"]},
    {"id": "io-order", "success": "Import 도 기존 순번 규칙(읽기 전 seq·성공 commit 뒤에만 applied·뒤 실패 시 앞 유효 요청 유지·layoutApplied 는 API 교체를 안 취소·expectedContent 는 배치에만·씬/계정/연결 변경 검사)을 그대로 따르고 envelope 검사 중에도 로딩 중 실행 요청 0. 확인: frontend tests/comfyLoadOrder.test.tsx·tests/comfyInsideView.test.tsx·tests/comfyRunWhileLoading.test.tsx 파일 전체 통과", "failure": "늦은 응답이 덮음, 뒤 실패로 앞 성공 취소, 로딩 중 실행", "required": true, "verification": ["7244bf073817444595569303519744a6"]},
    {"id": "io-ui", "success": "안쪽 위 줄(11-30 Jay 위 줄 정리) = 왼쪽은 경로만('캔버스 · 씬' 단추 › 'Comfy · 워크플로 이름', 그대로) · 오른쪽 끝에 순서대로 'ComfyUI Import' → 'ComfyUI Export'(영어 그대로) → 자동 배치 아이콘 단추(글자 없음, 아이콘 = 시안 ① '노드 이음' — 네모 셋을 선으로 이은 SVG, 단추 정가운데, title·aria-label '자동 배치 — 옮긴 자리·가져온 배치를 지우고 처음처럼', 하는 일과 저장된 자리 없을 때 흐림(disabled) 규칙은 지금 그대로) · 안내 글 줄('빈 곳을 끌면 범위 선택 …')·'↑ 밖으로' 단추·U 표시 없음(? 단추도 만들지 않음) — U 키와 왼쪽 '캔버스 · 씬' 누르기로 나가는 동작 그대로, Backspace 바꾸지 않음 · 밖 카드 새 ⋯ 메뉴의 'ComfyUI Export' 와 같은 처리 · 이름 창 = 기본 카드 이름·Enter 저장·Esc 취소·IME 조합 중 Enter 확정 안 함·두 번 누름에도 다운로드 한 번·취소 뒤 저장 0·입력 중 캔버스 단축키 안 먹음·초점 복귀 · 보기 모드에서 Import 잠금(기존) · 안내 글은 한국어·내부 용어 0·끝 '...' 0. 확인: frontend tests/comfyImportExportUi.test.tsx·tests/setComfyCardFit.test.tsx·tests/comfyCardIdleMini.test.tsx·tests/comfyInsideView.test.tsx 파일 전체 통과", "failure": "중복 다운로드, 취소 뒤 저장, 키 누출, 단추 이름·순서 다름", "required": true, "verification": ["0761f49005f24b61a9027ab7eb80196e"]},
    {"id": "io-old-0534", "success": "저장소 밖 고정 사본 D:\\ClaudeCode\\work\\old0534-v3(a82fa6c9)에 새 시험 파일만 추가(제품·기존 시험·해시 불변): envelope 가 든 파일의 /parse 응답이 envelope 없는 대조군과 같고, 카드에 넣기 → 저장 → 다시 읽기에서 content 보존·cfg 에 v3 노드 없음, 가짜 제출기의 최종 prompt 에서 운반 노드가 남으면 envelope 확인, Ref 빔·지원 안 하는 노드도 기존 실행 검사와 같음. 확인: npm.cmd --prefix D:\\ClaudeCode\\work\\old0534-v3\\frontend test -- --run tests/comfyApiEnvelopeCompatibility.test.tsx 와 D:\\ClaudeCode\\MV-hub-S-dev\\.venv\\Scripts\\python.exe -B -m pytest -q -p no:cacheprovider -c D:/ClaudeCode/work/old0534-v3/backend/pytest.ini --rootdir D:/ClaudeCode/work/old0534-v3/backend -o pythonpath=D:/ClaudeCode/work/old0534-v3/backend D:\\ClaudeCode\\work\\old0534-v3\\backend\\tests\\test_comfy_api_envelope_compatibility.py 통과(PYTHONPATH 환경 변수에 dev 경로 없이, 시험 안에서 app.__file__ 이 그 사본 아래인지 단언 — 새 판 코드를 불러와 거짓 통과하지 않게)(두 새 파일 SHA-256 기록)", "failure": "옛 판이 mvhub 를 옵션으로 노출·거절·cfg 에 v3 복원·오작동", "required": true, "verification": ["ec730594436247e2bed29010e37d56b5", "4b461aaae7554e48a5c48bb9860901ea"]},
    {"id": "io-old-1329", "success": "고정 사본 D:\\ClaudeCode\\work\\old1329-reader(fb91aaa2)에서 io-old-0534 와 같은 확인(새 시험 파일만). 확인: npm.cmd --prefix D:\\ClaudeCode\\work\\old1329-reader\\frontend test -- --run tests/comfyApiEnvelopeCompatibility.test.tsx 와 D:\\ClaudeCode\\MV-hub-S-dev\\.venv\\Scripts\\python.exe -B -m pytest -q -p no:cacheprovider -c D:/ClaudeCode/work/old1329-reader/backend/pytest.ini --rootdir D:/ClaudeCode/work/old1329-reader/backend -o pythonpath=D:/ClaudeCode/work/old1329-reader/backend D:\\ClaudeCode\\work\\old1329-reader\\backend\\tests\\test_comfy_api_envelope_compatibility.py 통과(PYTHONPATH 에 dev 경로 없이, 시험 안에서 app.__file__ 이 그 사본 아래인지 단언)(두 새 파일 SHA-256 기록)", "failure": "1329 가 envelope 파일을 거절·오작동", "required": true, "verification": ["000fe21be7b1420784f84367bf398ff8", "6b2ef2dd39c44ecf999380907d4b7bd0"]},
    {"id": "frontend-full", "success": "frontend 전체 vitest 통과", "failure": "다른 화면 회귀", "required": true, "verification": ["db6c2c43366843208d9dc121f3369224"]},
    {"id": "backend-full", "success": "backend 전체 pytest 통과(CONTENT_HUB_NO_PROXY=1) — 구간 나눠 받음", "failure": "다른 백엔드 회귀", "required": true, "verification": ["f33b2a6c721a4043aabeab555f3f88e5", "a0fd6b2e9a054cae8cefdf2bc154b95c", "b89cb42d8e62461dad539876ccdb71f9", "675cb437d6dd49d8b10f0b823b907b3c", "527bda06fe144d209d04d38159cea383", "5216aff679584fe280493e5ee80ef2d6", "7b6e7213f59942d897d9f6983807be81", "84fef0fb37fd4ef78a697628e1017be2", "c8d2f9ef2def4d589867e979fdb6a6da", "c6b5db6ee2a34006bbb32237aee46095", "0903a292af3e430bb1e57722ec4d0385", "0b5c25ee3d5c468388d29f29d8c6fe88", "38e4cc90c9e24de1a6524d45d05b6737", "abdf62ba3167410f803f4bfad2232d01", "4a0008ad9bac4220953f0c39f4f8808a", "856f2f45e98941dcbdd725e7789f84a3", "d86547f6920f4abcba367294ac223ddc", "bf0ec1f3301249d7abc395db887353c5", "6538b07d1f604757aebc8e4f60fa9c04", "d3c73e2419f04876924d599c60ee0dbe", "9eca62fb59d248b6864302e18afca10c", "819729878269434bad50e75c9fa419eb", "62ba8895491042f5a59be3481858e3dd", "07bdae9246e941c78decca9694b4342a", "1a2c901c12ac4be6802630682ff385d9", "6cbe3bafffe5423aa7eb2d1e3182b7ac", "2e9499ac037a429495fdeb527daad26f", "a483e1e7a2464a0a8073bebc9837ff9a", "0673ec08393c446598fe1360c9d801b7", "6fd9335d65d14048a2133a8e57600361", "c60450374dc448d3a1676357c2fb0d34", "ee63bcc46b8c4180af90e547fa5ee056", "4944b7bb16a9423a9f0d55e6b9b88ffd", "1d4603b663894e4e906b547cbf2d2963", "e9f1f08957644816adc154acdec89c93", "2ca47012e18644559e9a2c3ccc8e12bc", "0f9b1f65d2074aa290b66b4c49baaeb4", "765c6cc54b8e49b6a200b4264b994427", "4aa47161a9be4b53a61db4bb07500bd2", "5ebeb9c249df47d0954e032255a72c3c", "638779aa09f941c4854074e16b355616", "e3a4b1c70a9346ceb35e44f098afc332", "f486e05f18c14b7bb827afdded85746b", "533379432d844eddacbf35ebf5f9af3b", "f995cb4f6ebe401d9a932d329d945319", "79ba3b09f9264a469d9c416f953d96b8", "9d05bee65f1c4afdaae463ad7bee6a88", "ffc31981fd764a91a18e79b263fedb0e", "c529b75dc2a4475e8a4c5ae2a17e2f2f", "6f357c20d6434b37896a0d21dd73a136", "4192d10c9c76451c984e013f24c2e789", "a36b508d91564b94b2b2649711d15b3d", "3f00aeb2a191408582a89137227a923b", "4092b0211a7c45a49d1ffd9530d896ff", "ec0b66def8f342a381b9bc09dd242ae9", "85422f1e9cb34127a0b4196363a67580", "996f97152d2c48a898a86351e0cbf14d", "5bf88a43507a4096a7e2fa31ebae9541", "7e2e612a9fda4962837580f9c5b1ccb7", "729362d8d79b477b8853d5a7d50acf2a", "9cdcab7a114345759e49c39e92602937", "3b4f0f36863645eeb665e81ba9fa9f2c", "b66b48883e654aa5b60492624cc06dab", "988e6030e36541b295033382ea5ce509", "18821f51d46248d3b4a79a545e3fa84f", "ad001350260444f1804dc345fca2bb63", "c934e3a5ed034e9cb714c96cee5ad0c7", "2d1ab11a6bfd49218da9d31d87c842c4", "0552a4caf1a74f05b9521bbbca93241f", "e7d3c86c866e47bd8b15cca04a33272d", "e0aa57aacce44c7bbaf2ea4ae54da0aa", "83f1616ff32a422688f4e46c23dfb13a", "f1c9fdaba9c241298dc395713aaceea6", "056649765daa4cd2aaad9cb6f880091e", "764ba26b87064d3387b2eb8ce837a39d", "72bcb05bc0e54c969f1516340baa06e2", "efdc9e41452c462286a3a3e5b18bdf74", "f22310d8aced402d8d590166d8d4f079", "f86355fe634b4f13886aecc910bd08f0", "9d04bbb2bd8c4b06a9c31011177cd394", "9a8b4d54118e4f1bae7d8003716472e5", "51c26e5cc6e8440d9dc37e4114922c57", "f5f47d4242394f00b8be78270062c276", "def4aef490c344eca4865d71ff91e774", "afc6904ae3ff4904bb98c28998512899", "94d39e208606406d84209228be40940f", "e54984194c7841438bfb1f75241edabd", "6f22aa05332a4de5bd771183fbbf5fb8", "69d554791718450c8c7e968d9878377a", "23a2451b8970409cbe26118ad7d15f37", "7d194387f1324f25a9a8801e367b4f0c", "cf8020650e464ccea336aa1b895f6327", "1996f4b7820445d78c13e80667c5f644", "0aa2c986c5e044d2846e77a905844ea9", "e2590d8f2e9f4d0886d2bcb3aff5f321", "54bc2c66136c4f9285d47529d1c19265", "916af92cdf1a44f6ba7393b4f2213ed2", "09c78dbfa4f649a985f903cb204b1218", "e3b5fe882cdd474ebaab45ef40143b38", "b291d8b3d5834d0f925890e4e2cf9f61"]},
    {"id": "build-lint", "success": "frontend build·lint:architecture 0, check_code_map 문서에 없는 것 0, gen_inventory --check 통과(새 엔드포인트가 docs/inventory/endpoints.md 에 반영)", "failure": "타입·경계·코드 지도·생성 목록 낡음", "required": true, "verification": ["1f6b78f6d8944c3b960544a44fca0488"]}
  ],
  "decisions": [
    {"choice": "MV Hub 정보는 실제 노드 하나의 _meta.mvhub(최상위 항목 금지)", "why": "ComfyUI 프런트·서버와 옛 MV Hub 파서가 _meta 의 title 외 칸을 무시(이 PC ComfyUI 0.38.0·프런트 1.53.6 원본, 0534·1329 파서 확인) · 최상위 항목은 노드로 검사돼 깨짐", "alternative": "최상위 키·별도 파일", "revisit": "ComfyUI 가 _meta 처리 방식을 바꾸면"},
    {"choice": "Export 값은 프런트 값 수집 + 백엔드 기존 보정을 재사용하는 작은 Export API", "why": "Python 의 정수/FLOAT·동적 분기·비활성 칸 처리를 TypeScript 로 다시 만들면 실행과 어긋날 위험 · 업로드·실행은 하지 않음", "alternative": "프런트만으로 재현", "revisit": "—"},
    {"choice": "끊은 선은 Export 사본에 적용, 원본·cut 목록은 안 담음", "why": "ComfyUI·옛 판이 원래 선으로 실행하지 않게 · Import 뒤 '끊기 전 선 되살리기'는 포기(Import Undo 는 됨)", "alternative": "원본 + cut 목록", "revisit": "—"},
    {"choice": "공개 사본 규칙(J1=A) 재사용 + comfyPublic 왕복", "why": "남에게 주는 파일 — 비밀·내 PC 파일 위치 노출 방지, 가린 칸은 받은 쪽 실행 전 검사가 막음", "alternative": "원문 그대로", "revisit": "팀 안 공유 전용 옵션이 필요해지면"},
    {"choice": "Import 는 새 명령 importComfyWorkflow 하나, envelope 틀리면 통째 폐기", "why": "기존 교체 명령은 같은 content 의 다른 설정을 놓침 · 남이 준 파일의 일부만 믿으면 섞인 상태가 됨", "alternative": "replaceComfyWorkflow 재사용·부분 수용", "revisit": "—"},
    {"choice": "빈 캔버스 놓기·ComfyUI 실제 열기 실측은 이번 범위 밖", "why": "빈 캔버스 JSON 놓기는 씬 파일 경로라 새 기능 · ComfyUI 가 꺼져 있음(켜서 모델을 올리는 일은 범위 밖)", "alternative": "—", "revisit": "Jay 가 요청하면 / ComfyUI 켤 때 수동 확인"}
  ],
  "evidence": {
    "target": {"kind": "revision", "revision": "a2ca339e45bd9b6127d4086b2ee96869d46c4efc"},
    "design_sessions": [{"host": "claude", "session": "4f99e4b4-ffdc-4a9c-ab6f-0ae8e2c3e8b0"}, {"host": "codex", "session": "01a22ad2-b01f-7831-b56c-7947609406c6"}],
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
| Codex 합의 `01a22ad2`(계약 `07e91142`, 도구 0) | 1 | 중간 | Export API 응답에 '필요한 노드 정의'가 빠짐 — 공개 사본 처리가 정규화 전 캐시만 찾으면 정상 동적 입력도 분류 실패로 Export 중단 · 늦은 응답 거절 시험 | 반영 — io-values 에 '노드 정의 함께·정규화된 content 에 연결·계정/허브 바뀐 늦은 응답 거절' |
| Codex 합의 | 2 | 낮음 | 옛 판 시험 파일명·명령 구체화 | 반영 — io-old-0534/1329 에 파일명·명령 |
| Claude 합의 `260ac607`(계약 `07e91142`) | 1 | 중간 | `_meta.mvhub` 가 Import 말고도 content 에 들어옴 — [P] 창 파일 넣기(`SceneComfyModal.tsx:87-106` → `saveComfyConfig`), 옛 판이 저장한 씬·실행 기록 카드 → 새 판 Export 때 두 개가 되어 받는 쪽이 통째 폐기 | 반영 — io-format 에 '모든 content 변경 명령 입구에서 떼기·Export 는 기존 것 다 떼고 하나', touched_paths 에 SceneComfyModal.tsx |
| Claude 합의 | 2 | 중간 | Export API 범위 미정 — 보정 함수가 object_info 조회(Cloud 면 키로 통신), DB 쓰기·실패 처리·예외 문자열·요청 크기 | 반영 — io-values 에 '바깥 통신 = object_info 만·DB/기록/텔레메트리 쓰기 0·요청 크기 기존과 같음·예외 문자열 0·실패면 다운로드 0, 프런트 대체 채우기 없음' |
| Claude 합의 | L1 | 낮음 | envelope comfyPublic 을 cleanComfyPublic 으로 정리·redacted_slots 실제 칸 확인 | 반영 — io-trust |
| Claude 합의 | L2 | 낮음 | 같은 카드의 `📂 API` title 'ComfyUI Export(API) .json 불러오기'(`ComfyCard.tsx:346`)와 새 ⋯ 'ComfyUI Export'(내보내기)가 같은 말 반대 뜻 | 기록 — 기존 단추 이름 유지 결정 존중, Jay 화면 확인 때 짚기 |
| Claude 합의 | L3 | 낮음 | 옛 판이 mvhub 남은 content 로 실행하면 Comfy **Cloud** 로도 나감 — Cloud 서버가 낯선 `_meta` 칸을 받는지 정적 근거 없음 | 기록 — 미확인 위험(로컬 서버는 무시 확인) |
| Claude 합의 | L4 | 낮음 | ComfyUI 실제 열기 = Export 핵심 약속 → 완료 보고·릴리스 전 '수동 확인 남음' | 반영 — 보고에 남김 |
| Codex 합의 2차(계약 `b975e7c7`) | — | — | 반영 확인 | VIBE-AGREE `b975e7c7`(계약이 다시 바뀌어 재확인 요청) |
| Claude 합의 2차(계약 `b975e7c7`) | 1 | 중간 | mvhub 떼기가 '같은 content' 판정(`comfyCommands.ts:239·259`)을 틀어지게 해 옛 판 저장 씬에서 [P] 저장만 해도 역할·노드·값·배치가 지워짐(`:269-272·301-303`) | 반영 — io-format '양쪽 모두 mvhub 뗀 값으로 비교, mvhub 만 다르면 같은 워크플로' |
| Claude 합의 2차 | 2 | 중간 | 옛 판 사본 `backend/pytest.ini` 에 pythonpath 없음 → 실행 폴더에 따라 새 판 `app` 을 불러와 거짓 통과 | 반영 — io-old 명령에 `-c`·`--rootdir`·`-o pythonpath=<사본>/backend`, PYTHONPATH 에 dev 없음, 시험 안 `app.__file__` 단언 |
| Claude 합의 3차(계약 `ab493156`) | — | — | 2차 두 건 반영 확인 | VIBE-AGREE `ab493156`(Codex 3차 반영으로 계약이 다시 바뀌어 재확인 요청) |
| Claude 합의 3차 | L6 | 낮음 | 기존 교체는 content 가 완전히 같으면 comfyPublic 을 지우는데 새 규칙은 mvhub 만 다를 때 유지 — 더 안전한 쪽 · 가려진 Export 파일의 envelope 이 검사에 걸려 보통 API 로 들어가면 가림 표시가 안 돌아와 비운 파일 입력이 빈 값으로 실행될 수 있음(비밀 누출 아님, 기존과 같은 성격) | 기록 — 리뷰 때 확인 |
| Codex 합의 3차(계약 `ab493156`) | 1 | 중간 | '초기화 0'이 유효한 Import 에도 '기존 설정 유지'로 구현되면 안 됨 — io-atomic 과의 관계 명시 | 반영 — io-format '일반 교체·[P] 저장 규칙이고, 유효한 envelope 의 import 는 같은 content 라도 받은 설정 적용' |
| Codex 합의 3차 | 2 | 중간 | mvhub 만 떼도 content 해시가 바뀌어 insideLayout.contentKey 불일치로 배치가 무시될 수 있음 | 반영 — io-format '기존 content 에 유효했던 배치는 좌표 보존·contentKey 만 갱신, 원래 안 맞던 배치는 유효하게 만들지 않음' |
| Codex·Claude 합의 4차(계약 `d04d45ef`) | — | — | 반영 확인·새 모순 없음 | **VIBE-AGREE `d04d45ef`(양측)** |
| Codex·Claude 합의 5차(계약 `4e7248f6`, 11-30 Jay 위 줄 정리로 io-ui 만 바뀜) | — | — | 반영 확인·새 모순 없음(Codex 는 파일 도구가 없어 원문 첨부로 확인) | **VIBE-AGREE `4e7248f6`(양측)** |
| Claude 합의 5차 | L7 | 낮음 | 위 줄 정리로 고칠 기존 시험이 충돌 표보다 많음 — '↑ 밖으로' 단추를 누르는 `comfyInsideView.test.tsx:461·1096`, '자동 배치'를 글자로 찾는 `comfyInsideView.test.tsx:1497·1925·1940·1942·1953`·`comfyLoadOrder.test.tsx:631` | 반영(허용 목록) — 나가기는 U 키·경로 단추로 바꾸되 확인 내용(보드·카메라·저장 그대로, exit 한 번) 유지 · 자동 배치는 aria-label 로 찾도록만 바꾸고 흐림·누른 결과 기대 그대로 |

## 리뷰 지적과 판정

구현 중 판정(총괄): Codex 가 새로 더한 시험 'baked autogrow gap remains available'(묶음 중간 빈 칸을 Import 뒤 되살림)이 실패 — 되살리려면 계약 밖 `sceneEdges.ts` 묶음 수용 규칙을 바꿔야 하고 모든 기존 Comfy 카드의 그림 배정 순서가 바뀔 수 있어 **범위 밖**(더 작고 되돌리기 쉬운 쪽). 계약 io-cuts 는 'Export 사본에 끊은 선 적용·ComfyUI 배선 같음·끊은 목록 파일에 없음'만 요구 → 시험을 '알려진 한계'로 고정(`a092abeb`).

1차 독립 리뷰 = Claude 새 세션 `13291982`(읽기 전용 `--tools Read,Grep,Glob`, 설계·합의·구현 안 함, 후보 `a092abeb`) — **CHANGES**(높음 0·중간 3·낮음 7). 고침 = Codex 구현 세션 `01a22aee` 이어서, 한 번에.

| 번호 | 심각도 | 내용 | 판정 |
|---|---|---|---|
| 1 | 중간 | 옛 판이 저장한(content 에 mvhub) 카드에서 [P] 노출 칸 수정이 첫 저장 때 버려짐(`comfyCommands.ts:271-274` 덮어쓰기) | 반영 — 총괄 확인. 루프 제거·시험 |
| 2 | 중간 | 결과 있는 카드에 다른 워크플로 Import 뒤 Undo 해도 결과 연결이 안 돌아옴(감싼 `applyCards` 가 `removedForward` 메타를 버림, `useCanvasSession.ts:103-110`) | 반영 — 총괄 확인. 메타 넘김·Undo/Redo 시험 |
| 3 | 중간 | 실행되는 정상 카드가 Export 자기 검사에서 거절(비활성 분기 노출 칸·[P] 미디어 칸·너그럽게 저장된 이름) | 반영 — 설정을 만들기 전에 정리 |
| 4 | 낮음 | Export 백엔드 팀 키 받기 규칙이 `/parse` 와 다름 | 반영 — 같은 조건부 받기 |
| 5 | 낮음 | 밖 카드 ⋯ 단추가 늘 보임·겹칠 수 있음 | 반영 — 고른 카드에서만(📂 API 와 같은 `.sel` 규칙) |
| 6 | 낮음 | Export 오류 안내에 내부 표기(`7|field`·`Failed to fetch`) | 반영 — 사용자 문구 |
| 7 | 낮음 | JS 가 못 읽는 파일(NaN)이면 mvhub 가 카드에 남음 | 반영 — 계약 '어떤 경우에도' 를 지키게 그런 파일은 거절 |
| 8 | 낮음 | `CANVAS_SCENE_STORAGE.md:281` 미해결 문단 낡음 | 반영 — 알려진 한계로 |
| 9 | 낮음 | 거절 시험이 검사 하나씩을 따로 증명 못 함 | 반영 — 따로 시험 |
| 10 | 낮음 | 설정 insideLayout 이 정리 전 원본 · Ref 0개 알림 문구 | 반영 |

재확인 1차 = 같은 리뷰어 `13291982`(이어서, 고친 부분만, 후보 `73aeb684`) — 1~10 모두 해결 확인, 그러나 **CHANGES**(5번 고침이 새 중간 1 + 낮음 4). 고친 후보 `73aeb684` 로 받던 dev 시험 기록은 이 고침으로 지문이 바뀌어 중간에 멈춤(이전 후보 `a092abeb` 기록은 13조건 전부 통과 — 백엔드 전체 100구간 실패 0·프런트 전체 9261·옛 판 0534/1329).

| 번호 | 심각도 | 내용 | 판정 |
|---|---|---|---|
| R1 | 중간 | 고른 카드에서 ⋯(`top: 8px; right: 8px; z-index: 13`)가 카드 안 이름 줄의 ↻·⚙ 를 가리고 클릭을 가져감(CSS 계산 근거) | 반영 — 카드 밖 위 줄 📂 API 단추 바로 왼쪽에 한 묶음으로(고른 카드에서만), 카드 안엔 두지 않음(overflow 로 메뉴 잘림) |
| R2 | 낮음 | 못 읽는 파일 mvhub 거절이 값 "mvhub" 에도 걸림 | 반영 — 열쇠만 |
| R3 | 낮음 | Export 정리가 모르는 노드 칸·역할 없는 inputNodeOf 열쇠·범위 밖 좌표에 안 닿음 | 반영 — 고른 칸만·역할 열쇠만·범위로 맞춤 |
| R4 | 낮음 | 옛 v1 역할 편집 경로가 못 읽는 mvhub 사전 검사를 안 거쳐 예외 | 반영 — false + 안내 |
| R5 | 낮음 | 입력 오류 열쇠 찾기가 앞부분 일치("1|seed"⊂"11|seed") | 반영 — 경계 맞춤 |

- R1 고침 중 Codex 가 'Comfy' 이름표·결과 배지·⋯·📂 API 를 카드 밖 한 줄(`.scene-comfy-topline`, flex)로 묶음 → 총괄이 그 줄 컨테이너가 카드 폭 전체에서 클릭을 가로챔을 발견(pointer-events 미지정) → 컨테이너 none·배지 auto 로 고치게 함.
- 총괄 실측(내장 Chromium 156 + 실제 `base.css`·`scene.css`, 같은 카드 구조, 폭 180·320): ⋯ 는 카드 밖 위 줄, ↻·⚙·배지·📂 API 와 겹침 0, 고른 카드에서 ↻ 가운데 누르면 ↻ 가 받음, 카드 위 띠 빈 곳은 판으로 통과(고른·안 고른 카드 모두), 안 고른 카드는 ⋯·API 숨김. 좁은 카드(180px)는 줄이 두 단으로 접힘(겹침 없음).
- 재확인 2차 = 같은 리뷰어 `13291982`(후보 `a2ca339e`) — **PASS**(`VIBE-REVIEW-PASS … 4e7248f6… 48bd9814…`). 남은 낮음 1: Comfy 결과 배지가 flex 로 카드 정가운데에서 약간 왼쪽(300px 카드 약 30px, 추정 계산)·배지 옆 넓은 잡기 영역 없어짐·GPU '위 가운데'와 조금 다름 → **판정: 화면 모양 선택이라 Jay 5173 확인 때 함께 봄**(정가운데를 원하면 작은 후속).

## 통합 검증

- 작업실 흐름: Codex 1차 구현(`07d2590b` 코드·`408a324d` 문서, 시작 = 이름 바꾸기 후보 `c242623a`) → 총괄이 dev `e4264701`(이름 바꾸기·N2·밖 이름 정정) 합치기 `afa9a60d`(충돌 2 = `useCanvasSession.ts` import 이름·`scene.css` 블록, 양쪽 줄 모두 살림) → 빈 칸 시험 한계 고정 `a092abeb` → 리뷰 고침 `73aeb684`(+문서) → 재확인 고침 `a2ca339e`(+문서). 최종 후보 `a2ca339e` = dev `e4264701` 위 24파일.
- dev 작업 트리에 꺼내 지문 `48bd9814…` = 후보 지문 확인 뒤 guard 시험 기록 **116건 모두 통과**: io-format 62 · io-values 프런트 218 + 백엔드 171(+하위 77) · io-cuts 프런트 62 + 백엔드 29 · io-public 202 · io-trust 78 · io-atomic 133 · io-order 205 · io-ui 201 · **io-old-0534 프런트 1 + 백엔드 6 · io-old-1329 프런트 1 + 백엔드 6**(고정 사본 `a82fa6c9`·`fb91aaa2`, 새 시험 파일 SHA-256 `bbd81883…`·`d2e82456…`, 백엔드는 pythonpath·PYTHONPATH 를 사본으로만 + 시험 안 `app.__file__` 단언) · frontend-full 614파일 **9293 통과/11 skipped/실패 0** · **backend-full 5파일 구간 100개 실패 0** · build-lint 0.
- (앞 후보 `a092abeb` 로도 같은 13조건이 모두 통과했고, Codex 샌드박스의 백엔드 104 실패·67 오류는 샌드박스 환경 탓 — 밖에서는 0.)
- guard 통합 검사(integrate, major, `--revision a2ca339e`) 통과 → 후보 24파일 add → `merge --ff-only` `e4264701..a2ca339e`.
- ComfyUI 호환 근거(정적, 이 PC 원본): 서버는 `_meta` 에서 `title` 만 읽음(`ComfyUI\execution.py:1143·1160`), 프런트 API 파일 열기도 `n._meta?.title` 만(`comfyui_frontend_package\static\assets\settingStore-DDHzGrHr.js:196`, 소스맵 `app.ts:2256–2270·2306–2425`) — `mvhub` 는 해석 안 함. **실제 ComfyUI 열기·Cloud 의 낯선 `_meta` 처리·ComfyUI 에서 다시 저장했을 때 mvhub 보존은 미확인**(ComfyUI 꺼져 있음, 유료·라이브 금지).
- 알려진 한계: Export→Import 뒤 묶음 중간 빈 칸은 다시 채울 칸으로 안 되살아남(ComfyUI 배선은 같음) · 재확인 남은 낮음(배지 위치) = Jay 5173 확인 때.
- 중간 빈 칸 후속(11-30 밤, Codex `01a22cbb` 합의): 화면 규칙만 바꾸는 A·B 안은 기각(배정이 끊은 칸만 물리 경로·나머지는 묶음 키로 가서 불완전 · ByteDance 노드는 reference_images 순서가 결과에 들어감 · 용량 0 묶음이 살아나 '묶음 선택 필요'로 막힐 위험) → 이번 배포는 지금 동작 그대로, 고친다면 다음 릴리스에 C(봉투에 원래 채움 순서·필수·끝 위치를 그 카드에만 보존, 저장 형식이 바뀌는 큰 일).
- 배포 검토(후보 `ca4f63cd`, Codex `01a22cb7`) NOT READY 두 지적(Export 비밀값·이름 제어문자)은 [Comfy_Export_비밀가림_이름글자_2026-11-30.md](Comfy_Export_비밀가림_이름글자_2026-11-30.md) 에서 고침(dev `14d4d62a`).
- 남은 것: Jay 5173 확인(안쪽 위 줄 = 경로 + 오른쪽 Import·Export·자동 배치 아이콘, 밖 카드 고르면 위 줄 ⋯→ComfyUI Export, Export 이름 창, 파일 다시 넣기, 좁은 카드 위 줄 두 단·배지 자리).
