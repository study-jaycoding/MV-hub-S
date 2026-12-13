---
owner: vibe-intent
reviewer: Claude 36f95c47 PASS(높음·중간 0, 낮음 3 기록)
status: 완료
updated: 2026-12-13
touched_paths: vibe-intent
---

# U20 — 늦게 돌아온 자기 저장본이 입력을 지우는 문제 (표 후속 가·나 + 다른 카드)

## 왜 하나

[U12 기록](canvas_u12_table_2026-12-12.md) 결정 ③에 남긴 표 입력 손실 후속이다. 하나의 판을 팀 기본으로 켜기 전에 반드시 끝내야 하는 네 가지 중 데이터 위험이 있는 것이라 먼저 한다(Codex 01a26487 합의, 12-13).
**편집 모드(지금 팀 기본)도 같은 길을 지나므로 모든 사용자에게 걸린다.**

## 재현 (Codex 01a26da8, 시험 `frontend/tests/canvasU20InputRace.test.tsx`, Claude 재실행 9 통과·7 예상 실패)

- (가) **세션에 본문을 직접 주입한 재현에서는 빠진다.** 실제 상위 소유권·목록 합치기까지 지난 두 편집 창의 재현은 아니다(B 판정 참조).
  - 순서: A 가 '가' 저장 → '가나' 입력 → A 의 옛 자기 저장본('가')을 받아 판이 '가'로 돌아감 → B 창이 같은 표의 다른 칸을 바꾼 본문을 받음 → 입력칸도 '가' → '다' 입력 → **'가다' 저장**
- (나) 허브 공책 실제 경로는 **안 빠진다.**
  - `assetGraphNotes.ts:51` 은 편집 중 늦은 조회를 거른다.
  - `:102` 는 저장 응답의 revision 만 쓴다.
  - 세션을 건너뛰고 억지로 넣을 때만 빠진다.
- **같은 손실이 다른 카드 5종에도 있다.** 글·메모·머리·출력·세트 카드(`TextCard:188`·`MemoCard:24`·`HeadCard:35`·`OutputCard:32`·`SetCard:188`)는 늦은 자기 저장본 '가'에 '가나'가 덮이고, 다음 입력이 '가다'로 저장된다.

## 원인

이 절과 B 판정의 기존 코드 줄 번호는 수정 전 `b588ae99d` 기준이다.

1. 자기 저장은 `writeSceneSnapshot`(`scenes.ts:280`)이 얼린 사본을 만들어 `patchSceneById` 로 쓴다.
   - 그다음 같은 씬이면 `mergePatchedSceneList` 가 최신 목록을 그대로 돌려준다(`useSceneCoordination.ts:111`·`:671`).
2. `useCanvasSession` 수신 effect(`useCanvasSession.ts:476~526`)는 **배열 참조가 다르면 바뀐 것으로 본다**(`:494`).
   - 그래서 `setCards`·참조 교체를 한다(`:512~518`).
   - 그 사본이 **지금 판보다 옛 상태에서 만든 것인지 보지 않는다.**
   - 느린 PC 에서 디바운스 저장이 '가' 상태를 쓰는 사이 '나'가 들어오면, 저장 반영 렌더가 '가' 사본으로 판을 되돌린다.
3. U12 는 표 입력칸만 사본 → 원본 출처(`tableSnapshotSources` WeakMap, `scenes.ts:276`)로 자기 표를 알아보게 했다.
   - 판 상태가 되돌아가는 근본은 남았다.
   - 다른 카드에는 그 보호가 없다.

## 설계 (Codex 확정)

### A. 세션 수신 계층에서 늦은 자기 저장본을 거른다 — 본 수정

- `writeSceneSnapshot` 이 사본 배열 세 개 → 원본 저장 요청 객체 출처를 WeakMap 에 둔다. 세 배열이 **같은 요청**에서 나온 경우만 인정한다.
  - 메모리에서만 쓰고, 직렬화하지 않고, 다른 창으로 보내지 않는다. 기존 표 출처는 그대로 둔다.
- 세션은 자신이 `onChange`로 보낸 요청 객체를 WeakSet에 기억한다(계정·씬 전환 때 새 집합).
- 같은 씬의 수신에서 정리된 cards·edges·groups가 같은 요청의 사본이고, **현재 세션이 실제 보낸 요청**이면 판 교체를 생략한다. 같은 값의 사본도 포함한다.
  - 전역 WeakMap에 있다는 사실만으로 자기 저장이라고 판단하지 않는다. 다른 세션·씬의 사본, 서로 다른 저장의 배열을 섞은 본문은 제외한다.
  - `onReceiveScene(id, false, false)`만 알리고 `syncCommitBaseline`·`differsFromCommit`·`checkpointReceived`는 호출하지 않는다.
  - `useSceneHistory.persist`는 `onChange` 호출 전 이미 기준선을 해당 요청으로 갱신한다(:315~316). 늦은 자기 사본으로 다시 갱신하면 더 최신 저장·Undo/Redo·외부 수신의 기준선을 되감을 수 있다. 자기 저장의 영속 확인은 기존 영수증과 U14 체크포인트가 담당하며, 이 수신은 확인 성공을 뜻하지 않는다.
- 셋 중 하나라도 출처가 없거나 현재 세션의 요청이 아니면 지금처럼 교체한다.
  - 다른 창 본문, 저장소가 바꿔 돌려준 배열, `settleComfyRunning` 이 새로 만든 배열이 이 경우다. 안전한 쪽으로 떨어진다.
- Comfy 실행 결과 전파(`:502~511`), 씬 전환(`:481~492`), 처음 메모 묶음(`:496`)은 지금 그대로 둔다.

### B. 다른 창 본문이 섞여 들어올 때 — 추가 병합 불필요

- 수신 상류는 활성 소유 창이면 외부 본문을 지키고, following 이면 교체한다(`useSceneCoordination.ts:317`, Codex 시험 :120).
- 판정: **following 동안 새 사용자 편집을 적용할 수 없다.** `following = followStore || !ownsScene(...)`(:317). App은 `followStore`에 `canvasFloating`을 전달한다(`App.tsx:283,301`). `ownsScene`은 `isCanvasFloating()`이면 거짓이며(`popupWindows.ts:1120~1125`), 이 값은 떠 있는 창·다른 주 탭을 따르는 창·일시 정지를 포함한다(:564~565).
- 세션의 `current()`는 `ownsScene`을 요구한다(`useCanvasSession.ts:68~69`). `commit`(:124~125), 제스처(:108), `useSceneInputCommit`의 `canPersist`(:53~54)에서 적용·저장을 거절한다. 단순히 UI가 숨겨진다는 설명에만 의존하지 않는다.
- 인계 전에 입력을 확정한다: 개별 창 열기는 `flushCanvasMemoryReturn()` 뒤 소유 상태를 등록(`popupWindows.ts:1407~1412`), 자식 창 준비는 `flushWriterInput(...)` 뒤 `sceneChildPreparing = true`(:1498~1499), 주 창 인계는 :1835에서 flush한다. 세션 settle은 화면 초안 확정·제스처 종료·밀린 저장을 수행한다(`useCanvasSession.ts:453~462`). 기존 창 인계 시험도 실행 대상으로 둔다.
- 따라서 활성 소유 창의 외부 통지는 `mergeExternalSceneList(..., false, ...)`를 지나 기존 본문을 보존한다. (가) 시험을 이 경로로 연결하고, following의 본문 교체·편집 거절은 별도로 확인한다. 초안과 외부 필드를 합치는 B 구현은 넣지 않는다.
- 허브 공책 억지 주입 시험은 실제 저장 경로가 아니므로 일반 기록 시험으로 바꾼다. 실제 PUT/GET 지연 시험은 보존한다.

### 바꾸지 않는 것

- 저장 형식, 서버, DB, 다른 창으로 가는 통지, 다른 탭 알림 문구
- Undo/Redo 의미
- 한글 조합(composition) 처리, 표 칸 Tab·Esc
- 카드 컴포넌트의 동기화 effect — A 로 닫히면 건드리지 않는다

## 완료 조건

1. `canvasU20InputRace.test.tsx` 의 예상 실패 7개가 실제 경로 기준으로 일반 `it` 통과로 바뀐다(B 판정에 따라 실제 경로가 아닌 것은 기록 시험).
   - 표·글·메모·머리·출력·세트: 늦은 자기 저장본을 받아도 '가나' 유지 → '가나다' 저장
2. 지금 동작을 지키는 시험이 통과한다.
   - 다른 창 변경 반영(following 교체·소유 창 보존)
   - 씬 전환
   - Comfy 실행 결과 전파
   - 저장 실패 때 되돌리기 보존
   - Ctrl+Z / Ctrl+Shift+Z
   - 한글 조합 중 수신
   - 표 칸 Tab
   - 처음 메모 묶음
   - **같은 내용 자기 사본에 판을 다시 그리지 않음**(가능하면 렌더 수로 고정)
3. 프런트 전체 시험, `npm.cmd run build`, `npm.cmd run lint:architecture`, `python tools/check_code_map.py` 가 통과한다.
4. 격리 앱 실측(Claude): 2,000장, CPU 4배, 두 판 모두에서 표 칸과 글 카드에 빠른 세 글자(0.12초 간격) 입력을 회차마다 확인한다.
   - 입력칸과 저장 값이 모두 '가나다'(빠짐 0)여야 한다.
   - 표식 끈 11장면은 dev 와 같아야 한다.
   - 기존 조작 실측(끌기·크기·연결·표·범위 선택·가위)에서 편집 모드가 나빠지지 않아야 한다.
5. 설계·구현에 참여하지 않은 강한 모델이 읽기 전용으로 독립 리뷰해 PASS 한다(높음·중간 0).

## 시험 명령 (명령 작업 폴더 `D:\ClaudeCode\work\gpu-u20`)

`frontend/node_modules`는 dev에 연결돼 있다. 설정 번들 임시 파일을 그쪽에 쓰지 않도록 `configLoader: runner`를 사용하며 Vitest 캐시는 이 작업실 경로로 제한한다. 시험 프로세스 안에서만 `frontend`로 이동해 기존 CSS 상대경로 시험을 유지한다.
```powershell
node --input-type=module -e "import { startVitest } from './frontend/node_modules/vitest/dist/node.js'; process.chdir('frontend'); const ctx = await startVitest('test', [], { configLoader: 'runner', watch: false, cache: false, maxWorkers: 4 }, { cacheDir: 'D:/ClaudeCode/work/gpu-u20/.u20-vitest-cache' }); await ctx.close();"
npm.cmd --prefix frontend run build -- --configLoader runner
npm.cmd --prefix frontend run lint:architecture
python tools\check_code_map.py
```

## 위험

- **잘못 거르면 남의 변경을 버린다.** 그래서 출처가 셋 다 자기 사본일 때만 거르고, 아니면 지금처럼 교체한다.
- 되돌리기 기준선을 잘못 두면 저장 실패 보존이 깨질 수 있다. U14 에서 '지문을 write() 저장 확인 뒤로' 옮긴 계약이 있다.
- 모든 사용자 공통 경로다. dev 통합은 guard 큰 일 계약(양측 합의·독립 리뷰·시험 기록)으로 한다.

## Codex 확정

- 2026-12-13, 기준 `b588ae99d`. Claude가 추가한 이 문서와 기존 재현 시험 외 변경이 없는 상태에서 검토했다. 카드 수정·저장 형식·통지 변경 없이 A로 진행한다.
- B는 소유권 검사와 입력 인계 순서를 직접 읽어 추가 병합 불필요로 판정했다. 재현의 범위를 세션 강제 주입과 실제 상위 수신 경로로 구분했다.
- A는 세 배열의 동일 요청 출처 + 현재 세션의 발신 기록을 모두 요구하도록 좁혔다. 남의 변경을 자기 저장으로 오인할 위험을 줄이기 위해서다.
- 자기 사본 수신 때 기준선을 다시 쓰지 않도록 정했다. 저장 호출이 이미 갱신한 기준선과 U14의 영수증 확인 절차를 유지하기 위해서다. 출처 없는 외부·Comfy 정리·씬 전환은 기존 수신 절차를 유지한다.
- 완료 조건 1~3은 구현·자기 검증 범위다. 조건 4의 격리 실측 및 조건 5의 독립 리뷰는 Claude 총괄에게 인계하며 완료로 표시하지 않는다.

### 구현·자기 검증

- 제품 수정은 `frontend/src/lib/scenes.ts`의 사본 출처 기록과 `frontend/src/features/canvas/useCanvasSession.ts`의 발신 추적·수신 필터뿐이다. `frontend/tests/canvasU20InputRace.test.tsx`의 예상 실패는 모두 일반 시험으로 전환했다. 공책 강제 주입은 실제 경로가 아닌 동작 기록으로 유지했다.
- 경계 시험: 같은 내용의 자기 사본은 판 배열 교체·중복 저장 없음, 일부 출처 누락·혼합 출처·다른 발신자는 반영, 외부 수신 뒤 옛 자기 사본은 외부 값을 되감지 않음, 씬 전환·재진입, 최신 저장 뒤 지연 사본과 Ctrl+Z·Ctrl+Shift+Z를 확인했다.
- 자기 검토: 전역 출처만으로 자기 저장을 판정하지 않는다. 정리 함수가 만든 새 배열은 출처가 없어 기존 수신 절차로 간다. 외부 Comfy 결과 전파와 씬 전환 분기는 바꾸지 않았다. 자기 사본만 조기 반환하여 오래된 결과가 Undo에 재전파되는 것도 막는다.
- U14: `useSceneHistory`는 저장 직전 기준선을 갱신하고, 이번 래퍼는 영수증을 그대로 반환한다. `sceneUndoPersistence.write`의 영수증 성공 대기 → 지문 생성 → 저장본 대조(:448~451)는 변경하지 않았다. `canvasDocumentSession`의 영수증 동일성 시험, `sceneUndoPersistence`와 `undoAfterComfyResult`의 실패·복원 시험으로 확인했다.
- 관련 1차: U20·sceneTable·canvasDocumentSession **3파일 112 통과**. 경계 추가 후 U20·undoAfterComfyResult·sceneUndoPersistence·sceneMemo·canvasOneWriter·canvasSceneOwnership **6파일 200 통과**. 한글 조합·표 Tab·처음 메모 묶음은 기존 시험을 재사용했다.
- 전체 Vitest: **675파일 11,371 통과·11 건너뜀·0 실패**, 종료 0, 255.73초(`logs/u20-vitest-full.log`, Git 제외). 신규 U20 시험은 **23개 모두 일반 시험 통과**, 예상 실패 0이다. 전체 시험 종료 뒤에도 제품·시험 파일의 아래 지문이 같은지 확인했다.
- `npm.cmd --prefix frontend run build -- --configLoader runner`: 종료 0, 타입 검사·686모듈 빌드 통과. 500kB 초과 청크 경고가 있으며 이번 범위에서 분할하지 않았다.
- `npm.cmd --prefix frontend run lint:architecture`: 종료 0. 코드 지도: 없는 참조 0·미등재 코드 0.
- graft: 설치는 확인했으나 `powershell -NoProfile -File tools\graft.ps1 build`가 실행 정책(`running scripts is disabled`)으로 종료 1. 정책 우회·지침 변경 없이 중단했고 `check`는 미실행이다. 탐색 근거는 원본 코드·rg·직접 시험이며 색인 완료로 보고하지 않는다. 사용 스킬은 Ponytail, graft 안내(마무리 검사 시 읽음)다.
- 완료 조건 1~3 통과. 보조 색인 갱신은 위 실행 정책 차단으로 미확인이다. 출처 없는 수신은 기존대로 반영하므로, 소유권 관문을 우회한 강제 본문 주입까지 초안을 보존하는 기능은 추가하지 않았다.
- 커밋·다른 작업실 쓰기·배포 없음. 프로젝트 기록은 이 문서로 통합하며, 볼트는 프로젝트 전용 변경이라 기록하지 않는다. 독립 리뷰·CPU 4배 실측은 미실행이다.

검증 대상 SHA-256(문서 제외, 제품·시험 파일은 전체 시험 중 불변):

| 파일 | SHA-256 |
|---|---|
| `frontend/src/lib/scenes.ts` | `60A70462C002D11D3A092115B0F74CCE8F611D4059D28896557584F242C6C883` |
| `frontend/src/features/canvas/useCanvasSession.ts` | `20732A98E0427D4215CB2B143578D587749B97F4888578B93695F08EA3291F27` |
| `frontend/tests/canvasU20InputRace.test.tsx` | `39836937F2C7C66A79367621C20DA4637E5190784B3B82489BB76FD0666449C6` |

## 독립 리뷰 (Claude 36f95c47, 2026-12-13, 읽기 도구만·MCP 끔)

설계·구현에 참여하지 않은 Opus 5.5 세션이 커밋 `4be4e14b`(코드)·`69e5ce98`(문서)를 코드로 읽어 판정했다. **PASS, 높음·중간 0, 낮음 3.** 셸이 없어 시험은 돌리지 못했다(시험은 아래 시험 기록이 담당).

- 확인한 것:
  - 출처 표시가 붙는 배열은 `updateScene` 반환값뿐이다. 저장소 안 사본(`writeScenePatch` 의 `frozen(patch)`)과 저장소를 다시 읽는 모든 길(MCP 새로고침·`mcpPlans`·`sceneWriter` `changed`·백업·공책)에는 출처가 없어 기존처럼 교체된다.
  - 셋 중 하나라도 새 배열이면 교체된다.
  - Comfy 상태만 바뀌는 수신은 원래 이 effect 를 다시 부르지 않는다.
  - 저장 실패 때도 effect 가 돌지 않는다.
  - 기준선은 `persist`·`commitDerivedState`·undo 가 `onChange` 전에 이미 갱신하므로 건너뛰는 것이 맞다.
  - `ownSnapshots` 의 객체가 `writeSceneSnapshot` 까지 같은 객체로 간다.
- 낮음(기록만):
  1. 저장된 Comfy 카드가 아직 running 인데 지금 실행 중이 아니면 `settleComfyRunning` 이 새 배열을 만들어 출처 확인이 빠진다. 그 구간에서는 늦은 자기 사본이 예전처럼 입력을 되돌릴 수 있다. 안전한 쪽(교체)이고 데이터 위험은 아니다.
  2. 시험이 저장 함수를 대역으로 써서 `patchSceneById` → `updateScene` → `mergePatchedSceneList` 연결 전체를 지나지 않는다.
  3. 편집 중 같은 씬의 저장소 새로고침(MCP `refreshSceneById` 등)은 여전히 판을 교체한다. 남의 변경을 받는 올바른 동작이며, 아직 저장 안 된 입력이 그때 덮일 수 있는 것은 기존 위험이다.

## dev 통합 판정 (계약은 맨 끝)

- 통합 후보는 **코드 커밋 `4be4e14b` 하나**다. 작업실의 문서 커밋 `69e5ce98` 은 넣지 않는다. 이 문서가 dev 기록으로 그 자리를 대신한다(같은 경로라 합칠 때 겹치지 않게).
- 기준 빌드 `77977b5a`(repoU18f)와 후보 빌드 `4be4e14b`(repoU20)의 차이는 U20 세 파일뿐이다(`git diff --stat`).
- 격리 앱 실측 도구 `mix16_ops_u20.py` 는 `mix16_ops.py`(U18 고정본, 해시 그대로)에 글·메모 카드 빠른 세 글자 조작(`textin`)만 더한 사본이다.
  - 판 아래 약 190px 은 아래 패널이 덮어서, 판 위쪽의 가리지 않은 글·메모 카드를 고른다. 이 장면에서는 메모 `MEM0113` 이다.
  - 짧은 시험(판정 밖, u20smk8)에서 두 판 모두 입력칸·저장 값 '가나다'·되돌리기 성공을 확인했다.
- 판정 전에 문턱을 정했다. 합의 전에 시작했던 실측(b20x)은 결과를 보기 전에 멈췄고 판정에 쓰지 않는다.

### 계약 합의 1차 (d282e891, 2026-12-13) — 둘 다 고칠 점

- Codex 01a26344
  1. 낮음 1을 '데이터를 잃지 않음'으로 단정하지 말고 남는 입력 손실 위험으로 범위·재현·후속 조건을 적으라고 했다.
     - 결정 4에 코드 근거를 넣어 고쳤다. 자기 사본은 정리 함수 셋을 같은 배열로 지나고, 리뷰가 든 구간은 자기 사본으로는 생기지 않는다(재현 시험 없음). 정리 함수가 바뀌면 남는 위험으로 적었다.
  2. 합만으로는 한 조작의 큰 악화가 가려진다고 했다.
     - 조작별·첫 끌기 보조 문턱을 실측 전에 더했다.
  3. 실행별 회차 0~4 와 끌기 되돌리기 범위를 판정 글과 맞추라고 했다.
     - 판정 스크립트·계약 글을 고쳤다.
- Claude 296ce841(중간 1): 판정 실패 규칙이 없어 같은 태그로 다시 잴 수 있다고 했다.
  - measure 기준 (4)에 실패 규칙을 넣고, `final_u20.ps1` 이 판정 태그가 있으면 시작하지 않게 했다.
  - 낮음 '글 입력 카드는 모든 실행에서 같은지'도 고쳤다.

### 계약 합의 2차 (abae8037, 2026-12-13) — 둘 다 동의

- Codex 01a26344(14:17:18)와 Claude 296ce841(14:17:27)이 모두 `VIBE-AGREE` 줄을 줬다.
- 판정 자료의 합의 시각(`T_AG`)은 둘 중 늦은 14:17:27 이다.
- 리뷰어 36f95c47 은 결정 4의 코드 근거(`useSceneHistory.ts:253·321·364`)를 직접 열어 확인했다. 판정을 그대로 두고 통합 판정 줄(지문 `8fb42f29`)을 줬다.

### 판정 실측 (final_u20, 14:21~15:21, 한 번만)

- 기준 `77977b5a` 대 후보 `4be4e14b`, CPU 4·1, 두 판, 8조작 × 5회 × 실행 2.
- **`U20 MEASURE OK`**
  - 후보의 표 칸·글 입력은 모든 판·CPU 에서 10/10 정확했다.
  - 기준도 이 격리 앱에서는 10/10 이었다. 늦은 자기 사본 경합은 vitest(`canvasU20InputRace`)가 고침 전 실패 7로 재현한다. 이 실측은 회귀가 없는지와 실제 앱에서 입력이 맞는지를 본다.
- 판·CPU 마다 최대 멈춤 중앙값 합 (기준 → 후보):

| 판·CPU | 최대 멈춤 합 | 놓친 프레임 합 |
|---|---|---|
| 4배 하나의 판 | 1666 → 1463 | 304 → 258.5 |
| 4배 편집 모드 | 1904 → 1784 | 527.5 → 518.5 |
| 1배 하나의 판 | 253 → 181 | 7.5 → 2 |
| 1배 편집 모드 | 324 → 216 | 12.5 → 4 |

- 조작별·첫 끌기 보조 문턱도 모두 넘지 않았다.
  - 가장 크게 오른 칸은 4배 편집 모드 범위 선택(81 → 108ms, 문턱 138)과 1배 첫 끌기(27 → 36ms, 문턱 75)다.
- 표식 끈 11장면은 기준과 같다(`FLAGOFF SAME`).

### dev 통합 (2026-12-13)

- 시험 기록 6개가 모두 종료 0 이다.
  - 프런트 전체: 675 파일, 11,371 통과·11 건너뜀
  - 빌드, 경계 검사, 코드 지도
  - 꺼짐 11장면: 같음
  - measure: `U20 MEASURE OK`
- 통합 검사를 통과한 뒤 `b588ae99..4be4e14b` 를 ff 로 넣었다.
- 남은 것(이 작업 밖):
  - 팀 기본 켬 전 확인 ①③⑤(⑤ 는 Jay 자료 결정)
  - Jay 5173 손 확인
  - main 병합·릴리스

(리뷰·시험 기록은 아래 계약 블록의 evidence 에 있다.)

## dev 통합 계약 (2026-12-13, Claude 총괄)

```vibe-intent
{
  "schema": 1,
  "id": "canvas-u20-input-race-2026-12-13",
  "root": "D:/ClaudeCode/MV-hub-S-dev",
  "owner": {
    "host": "codex",
    "session": "01a26da8-fc53-7630-a755-0933ad038f15"
  },
  "risk": {
    "level": "major",
    "reason": "캔버스 세션 수신(useCanvasSession)은 편집 모드(팀 기본)와 하나의 판 모두가 지나는 공통 경로다. 늦게 돌아온 자기 저장 사본을 거르는 조건이 넓으면 다른 창·저장소·Comfy 결과 변경을 버리고, 좁거나 기준선을 잘못 두면 입력 글자가 빠지거나 저장 실패 보존·되돌리기가 틀린다(데이터급). 저장 형식·서버·DB·다른 창 통지·카드 컴포넌트는 바꾸지 않는다."
  },
  "goal": "느린 PC 에서 디바운스 저장이 옛 상태('가')를 쓴 뒤 그 저장 반영 렌더가 판을 옛 상태로 되돌려, 표·글·메모·머리·출력·세트 카드에 빠르게 친 글자가 빠지던 것('가나다'가 '가다'로 저장)을 막는다. writeSceneSnapshot 이 사본 배열 세 개의 같은 저장 요청 출처를 메모리에 기록하고, 세션은 자신이 보낸 요청을 기억해 같은 씬 수신이 세 배열 모두 자기 요청의 사본일 때만 판 교체·기준선 재설정을 건너뛴다. 출처가 없거나 섞였거나 다른 세션의 것이면 지금처럼 교체한다.",
  "touched_paths": [
    "frontend/src/features/canvas/useCanvasSession.ts",
    "frontend/src/lib/scenes.ts",
    "frontend/tests/canvasU20InputRace.test.tsx"
  ],
  "criteria": [
    {
      "id": "front-full",
      "success": "프런트 전체 vitest 가 후보 코드(4be4e14b)와 frontend·backend·tools 차이 0 인 깨끗한 작업실(gpu-u20)에서 0 실패. canvasU20InputRace 의 예상 실패 0",
      "failure": "실패 또는 시간 초과 1개 이상",
      "required": true,
      "verification": [
        "b447344abe3a457a968f52759e7ea2fb"
      ]
    },
    {
      "id": "build",
      "success": "npm run build(타입 검사 포함) 통과",
      "failure": "타입 또는 빌드 오류",
      "required": true,
      "verification": [
        "1bc93ced96104948a54e8cd3d464e7c0"
      ]
    },
    {
      "id": "lint",
      "success": "lint:architecture 오류 0",
      "failure": "경계 검사 오류 1개 이상",
      "required": true,
      "verification": [
        "d94e216d1db14633bf496c799b457c9c"
      ]
    },
    {
      "id": "codemap",
      "success": "check_code_map 존재하지 않는 참조 0·문서에 없는 코드 0",
      "failure": "하나라도 있음",
      "required": true,
      "verification": [
        "0ed5729e60884eb89ea72b203306193a"
      ]
    },
    {
      "id": "flagoff-same",
      "success": "표식을 끈 편집 모드에서 dev 머리 코드 빌드(77977b5a — dev b588ae99 와 frontend·backend·tools 차이 0)와 후보 코드 빌드(4be4e14b)에 같은 입력열 11장면을 격리 앱(창 없는 크롬, CPU 1배)으로 넣은 결과의 좌표·선택·되돌리기/다시 하기·저장이 시간·프레임 칸만 뺀 줄마다 같음. 시험 기록은 flagoff_cmp.py(결과 파일 rev 대조 포함)의 종료 코드 0",
      "failure": "한 줄이라도 다르거나, 결과 파일이 없음·오류이거나, 장면별 최소 결과 줄 수보다 적음",
      "required": true,
      "verification": [
        "66ce8e4a8f854d2181f762fdcbc714d0"
      ]
    },
    {
      "id": "measure",
      "success": "격리 앱 2,000장 16종 같은 장면(표 카드 TBL0102, 글 입력 카드 = 판 위쪽 가리지 않은 글·메모 카드, 실행마다 같은 카드), 기준 = dev 머리 코드 빌드(77977b5a), 후보 = U20 코드 빌드(4be4e14b). 도구 mix16_ops_u20.py(U18 고정 도구 mix16_ops.py + 글·메모 빠른 세 글자 조작 textin). CPU 4·1 마다 기준·후보 각 2번 번갈아(4배 B C C B, 1배 C B B C) × 두 판(하나의 판·편집 모드) × 8조작(끌기·크기·연결·표 칸 세 글자·글/메모 세 글자·범위 선택·고른 것 끌기·가위) × 5회, 이 계약 양측 합의 뒤 새로 잰 자료만(판정 스크립트가 실행 로그를 만든 시각·result.json 수정 시각으로 검사, 태그 u20b4a·u20b4b·u20c4a·u20c4b·u20b1a·u20b1b·u20c1a·u20c1b). (0) 실행마다 조작마다 회차 0~4 가 정확히 한 번씩, 글 입력 카드는 모든 실행(판·CPU·기준·후보)에서 같은 카드. (1) 정확: 후보 모든 회차에서 표 칸이 입력칸 '가나다'·저장된 표 0행 0열 하나만 빈 칸→'가나다'(표 모양 그대로)·되돌리기 성공, 글·메모 카드가 입력칸·저장 값 모두 원래 글에 '가나다' 한 덩어리만 더해짐(빠짐 0)·되돌리기 성공, 나머지 6조작 결과가 맞음 — 끌기는 놓은 뒤 저장됨(짝수 회 옮기고 홀수 회 제자리로 끌어 되돌리기 검사 없음), 범위 선택은 고른 수 14장(되돌리기 없음), 크기 바뀜·연결됨·끊김·고른 것 끌기 상자 안 8장 = 움직인 8장은 되돌리기 성공까지. 기준은 6조작만 맞아야 하고 두 입력 조작은 기록만 한다. (2) 저장 결과: 끌기 저장 좌표, 고른 것 끌기 저장된 8장 이동량(한 값)과 상자 밖에서 함께 움직인 카드·이동량이 같은 판·CPU·회차 번호끼리 기준·후보 모든 실행에서 같다(허용 오차 0). (3) 나빠지지 않음: 판·CPU 마다 8조작의 '조작별 최대 멈춤 중앙값(10회)' 합이 후보 <= 기준 × 1.10, '조작별 놓친 프레임 중앙값' 합이 후보 <= 기준 × 1.10 + 2 — 각 실행 첫 끌기(rep 0)는 이 중앙값에서만 뺀다. 큰 악화 보조 문턱: 판·CPU·조작마다 후보 최대 멈춤 중앙값 <= 기준 × 1.5 + 17ms, 놓친 프레임 중앙값 <= 기준 × 1.5 + 3. 첫 끌기 따로: 판·CPU 마다 두 실행 첫 끌기 평균이 최대 멈춤 후보 <= 기준 × 1.5 + 34ms, 놓친 프레임 후보 <= 기준 × 1.5 + 6. 판정은 u20_measure_check.py 의 종료 코드 0. (4) 실패 규칙: 판정이 실패하면 같은 후보·같은 태그로 다시 재지 않고 dev 통합을 멈춘다(실행 스크립트 final_u20.ps1 은 판정 태그 폴더·로그가 하나라도 있으면 시작하지 않는다). 고친 뒤에는 새 후보·새 태그·새 계약 합의로 한 번만 판정한다. 같은 지적을 두 번 고친 뒤 또 실패하면 근거를 A/B 로 정리해 Jay 에게 묻는다",
      "failure": "후보 조작·입력 결과 1회라도 틀림(글자 빠짐 포함), 기준 6조작 결과 틀림, 저장 결과가 기준과 다르거나 기록 없음, 판·CPU 하나라도 합 조건 실패, 조작 하나·첫 끌기가 보조 문턱을 넘음, 회차가 0~4 한 번씩이 아님, 글 입력 카드가 실행마다 다름, 결과 없음·rev·실행 조건(판·CPU·회차·표 카드·카드 수) 불일치, 합의 전 자료",
      "required": true,
      "verification": [
        "686098367c13477d8551a637911839f7"
      ]
    }
  ],
  "decisions": [
    {
      "choice": "고치는 곳은 세션 수신 계층 하나(A): writeSceneSnapshot 이 사본 cards·edges·groups 세 배열 → 원본 저장 요청 객체를 WeakMap 에 기록하고(sceneSnapshotSource, 세 배열이 같은 요청일 때만 인정), useCanvasSession 이 자신이 onChange 로 보낸 요청을 WeakSet(계정·씬마다 새 집합)에 기억해, 같은 씬 수신이 자기 요청의 사본이면 판 교체를 건너뛰고 onReceiveScene(id, false, false)만 알린다. 카드 컴포넌트·저장 형식·통지는 바꾸지 않는다. 다른 창 본문과 초안을 합치는 B 는 넣지 않는다",
      "why": "재현(Codex 01a26da8, canvasU20InputRace): 수신 effect 가 배열 참조만 보고 옛 자기 사본으로 판을 되돌렸다(useCanvasSession.ts:494·512~518, b588ae99 기준) — 표(U12 출처는 입력칸만 보호)·글·메모·머리·출력·세트 모두 같은 원인. B 판정(Codex): following 이면 세션 current()·commit·canPersist 가 편집을 거절하고(useCanvasSession.ts:68~69·124~125, useSceneCoordination.ts:317, popupWindows.ts:1120~1125), 창 인계 전 입력을 확정한다(popupWindows.ts:1407~1412·1498~1499·1835). 전역 출처만으로 판단하지 않고 현재 세션의 발신 기록까지 요구해 다른 세션·섞인 본문을 자기 저장으로 오인하지 않는다. 독립 리뷰(Claude 36f95c47) PASS 높음·중간 0",
      "alternative": "(a) 카드 5종마다 초안 보존 — 원인을 그대로 두고 카드마다 같은 처리를 반복 (b) 표 출처(U12)를 모든 카드로 일반화 — 판 상태 후퇴는 그대로 (c) B 초안·외부 필드 병합 — 실제 경로가 없어 위험만 더함",
      "revisit": "두 창 이상에서 입력 글자가 빠졌다는 보고, following 창에서 편집이 가능해지는 변경, 세션을 거치지 않고 저장하는 길이 생길 때"
    },
    {
      "choice": "자기 사본 수신에서 syncCommitBaseline·differsFromCommit·checkpointReceived 를 부르지 않는다",
      "why": "useSceneHistory 의 persist(:314)·commitDerivedState(:322)·되돌리기 restoreState(:365)가 onChange 전에 이미 기준선(lastCommitRef)을 그 요청으로 갱신한다(4be4e14b 기준). 늦은 사본으로 다시 맞추면 더 최신 저장·되돌리기·외부 수신 기준선을 되감는다. 저장 확인은 기존 영수증과 U14 체크포인트(sceneUndoPersistence.write 영수증 → 지문 → 저장본 대조)가 그대로 맡는다 — 이 파일들은 바꾸지 않았다",
      "alternative": "기준선을 사본으로 다시 맞춤 — 최신 상태를 되감음",
      "revisit": "되돌리기 기준이 어긋났다는 보고, 저장 실패 뒤 되돌리기 보존이 깨졌다는 보고"
    },
    {
      "choice": "판정 실측 문턱(합의 전 결정): 정확·저장 결과는 회차마다 엄격히, 성능은 판·CPU 마다 8조작 중앙값의 합으로 후보 <= 기준 × 1.10(놓친 프레임은 +2)에 조작별·첫 끌기 큰 악화 보조 문턱(× 1.5 + 한두 프레임)을 더한다. U13~U18 의 칸별 '조금도 나쁘지 않을 것' 문턱은 쓰지 않는다. 판정이 실패하면 같은 후보·태그로 다시 재지 않고 멈춘다(measure 기준 (4))",
      "why": "U20 은 자기 저장 반영 렌더를 줄이기만 하고 끄는 동안·누르는 순간의 코드를 바꾸지 않는다 — 주 위험은 정확성(글자 빠짐·남의 변경 버림)이고, 이것은 회차마다 본다. 칸 하나의 최대 멈춤은 같은 빌드도 판정마다 18·36·18ms 로 흔들렸다(U18 5차 기록) — 칸별 엄격 문턱이면 변경과 무관한 흔들림으로 실패한다. 합은 넓은 악화를, 보조 문턱은 다른 조작의 개선에 가려지는 한 조작의 큰 악화를 잡는다(Codex 01a26344 합의 지적 2). 실패 뒤 다시 재기를 막는 규칙은 Claude 296ce841 합의 지적",
      "alternative": "U18 과 같은 칸별 문턱 — 흔들림 실패 위험 / 합만 — 한 조작의 큰 악화를 가림 / 성능 판정 없이 정확만 — 편집 모드 회귀를 못 봄",
      "revisit": "특정 조작이 느려졌다는 보고, 다음 판정 때"
    },
    {
      "choice": "독립 리뷰 낮음 1(정리 함수가 새 배열을 만들면 출처 확인이 빠져 예전처럼 교체됨)은 코드로 따져 '지금 자기 사본에는 일어나지 않음, 정리 함수가 바뀌면 남는 입력 손실 위험'으로 기록한다. 낮음 2(시험이 저장 함수 대역)·3(편집 중 같은 씬 저장소 새로고침은 교체 — 남의 변경을 받는 올바른 동작, 그때 저장 안 된 입력이 덮일 수 있는 것은 이번 변경 전부터의 위험)은 기록만 한다",
      "why": "수신 effect 는 출처를 정리 뒤 배열(useCanvasSession.ts:482~484)에서 본다. 정리 함수 셋은 바꿀 것이 없으면 같은 배열을 돌려준다(settleComfyRunning scenes.ts:419, liveSceneGroups sceneDerive.ts:86, freezeLegacyCollectorOrder sceneEdges.ts:1164). 자기 사본은 셋을 그대로 지난다: onChange 로 가는 스냅샷 세 곳이 모두 keep 없이 running 을 정리해 보낸다(useSceneHistory.ts:253·321·364 → 사본에 running 없음), 판 groups 는 수신 때 이미 live 만 남았다, 새 연결은 withCollectorOrder 로 순서를 받는다(edits.ts:270·322). 리뷰가 든 'running 으로 저장된 카드' 구간은 자기 사본으로는 생기지 않는다(재현 시험 없음, 코드 근거). 남는 위험의 범위: 앞으로 onChange 에 정리 안 된 스냅샷을 보내거나 순서 없는 연결·live 아닌 묶음을 판에 만드는 변경이 생기면, 그 구간의 늦은 자기 사본이 예전처럼 입력을 되돌릴 수 있다(교체로 떨어지므로 남의 변경은 버리지 않는다)",
      "alternative": "출처 판정을 정리 전 원본 배열로 옮기기 — 지금 근거로는 필요 없고, 정리 결과를 판에 반영하던 수신을 건너뛰게 되어 새 후보·재검증이 필요",
      "revisit": "Comfy 실행·연결 직후 입력 글자가 빠졌다는 보고, 세 정리 함수나 onChange 로 가는 스냅샷 정리가 바뀔 때(그때 출처 판정을 정리 전 원본 배열로 옮기는 것을 검토), 저장소 새로고침이 편집 중 입력을 덮었다는 보고"
    },
    {
      "choice": "통합 후보는 코드 커밋 4be4e14b 하나다. dev 를 4be4e14b 로 fast-forward 한 뒤 이 기록 문서를 따로 커밋한다. 작업실 문서 커밋 69e5ce98 은 넣지 않고 이 문서가 대신한다",
      "why": "기록 문서가 계약 블록을 담아 후보와 같을 수 없다. 같은 경로를 후보에 넣으면 합칠 때 겹친다",
      "alternative": "문서를 후보에 넣고 기록을 다른 파일로 — 같은 목적 문서가 둘이 됨",
      "revisit": "dev 머리가 b588ae99 에서 움직였을 때(다시 확인)"
    },
    {
      "choice": "작업 중 판단은 Jay 상시 지침(2026-12-12, 원문 \"권장과 추천대로 진행. 다음에도 물을게 있으면 코덱스랑 같이 합의해서 프로그램 딜레이와 기능이 더 좋은쪽으로 진행해서 완성해라.\")에 따라 Codex 와 합의해 정한다. main 병합·릴리스·공유 서버·유료 생성·실데이터 삭제는 이 지침 밖(Jay 확인)",
      "why": "U20 은 팀 기본 켬 전에 끝내야 할 네 가지 중 하나로 Codex 01a26487 과 합의했다",
      "alternative": "결정마다 Jay 질문",
      "revisit": "Jay 가 지침을 바꿀 때"
    }
  ],
  "evidence": {
    "target": {
      "kind": "revision",
      "revision": "4be4e14b42e743567b39686f00acbfe73d571cec"
    },
    "design_sessions": [
      {
        "host": "claude",
        "session": "0d4f4e81-a7fa-49c6-bebc-c259046f076e"
      },
      {
        "host": "codex",
        "session": "01a26da8-fc53-7630-a755-0933ad038f15"
      },
      {
        "host": "codex",
        "session": "01a26487-d260-7b90-bfc9-9fc3641d220c"
      }
    ],
    "consensus": [
      {
        "host": "codex",
        "session": "01a26344-c30f-7e51-94fe-96a6012e137c",
        "transcript": "C:/Users/FX-PC06/.codex/sessions/2026/12/11/rollout-2026-12-11T13-03-01-01a26344-c30f-7e51-94fe-96a6012e137c.jsonl"
      },
      {
        "host": "claude",
        "session": "296ce841-9dea-45f1-a8d4-5206a8c81fd3",
        "transcript": "C:/Users/FX-PC06/.claude/projects/C--Users-FX-PC06-AppData-Local-Temp-claude-s-075529548538-scratchpad/296ce841-9dea-45f1-a8d4-5206a8c81fd3.jsonl"
      }
    ],
    "review": {
      "host": "claude",
      "session": "36f95c47-15dc-412b-b7a2-e4bf9bbe6905",
      "transcript": "C:/Users/FX-PC06/.claude/projects/D--ClaudeCode-work-gpu-u20/36f95c47-15dc-412b-b7a2-e4bf9bbe6905.jsonl"
    }
  }
}
```
