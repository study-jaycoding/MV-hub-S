---
aliases:
  - test_dev MV Board 시험 원본
tags:
  - mvhub
  - mvhub/mvboard
status: active
updated: 2026-12-11
---

# test_dev — MV Board 를 이 PC 시험 원본에서 받기 (2026-12-11)

Jay 12-11: "우리 test_dev로 열면 업데이트된거 열리게 해줘".

## 실측

- 새 MV Board 판(0.1.5)은 아직 NAS 에 없고 이 PC 시험 원본(`D:\ClaudeCode\MV-board\hub_test_source`)에만 있다. NAS 공개는 팀 공개라 Jay 승인 때만 한다.
- dev 에는 `INSTALL_SOURCE.txt` 가 없다. `test_dev.bat` 을 그냥 켜면 백엔드에 `MVHUB_MVBOARD_SOURCE` 가 없어 새 판을 못 본다. 보드 탭을 누르면 깔린 판(0.1.1)이 그대로 열렸다. 14:56·15:06 에 켠 백엔드 환경을 직접 읽어 확인했다.
- 원본 경로를 넣는 별도 bat(`MV-board\run_test_dev_with_board.bat`)으로 켜자(15:14) 보드 탭이 0.1.5 를 설치하고 열었다(15:15, `%LOCALAPPDATA%\MVBoard\app\0.1.5`).

```vibe-intent
{
  "schema": 1,
  "id": "test-dev-mvboard-test-source-2026-12-11",
  "root": "D:/ClaudeCode/MV-hub-S-dev",
  "owner": {"host": "claude", "session": "bc2778d5-10db-4a26-8361-1e2b23866b87"},
  "risk": {"level": "minor", "reason": "로컬 개발 실행기 test_dev.bat 한 줄 — 옆 폴더 시험 원본이 있을 때만 MV Board 설치 원본 환경 변수를 넣는다. 호출자가 넣은 값이 먼저, 배포판·서버 실행기는 그대로. 커밋 되돌리기로 복구"},
  "goal": "test_dev.bat 을 두 번 클릭해 켜도 MV Board 를 이 PC 시험 원본(옆 폴더 MV-board\\hub_test_source)에서 받는다",
  "touched_paths": [
    "test_dev.bat",
    "docs/inventory/env_vars.md"
  ],
  "criteria": [
    {"id": "bat-source", "success": "test_dev.bat 의 앞부분만 떼어 돌렸을 때: 옆 폴더 시험 원본이 있으면 MVHUB_MVBOARD_SOURCE = 그 폴더의 정규 절대경로, 호출자가 넣은 값은 그대로, 파일은 ASCII", "failure": "값이 다르거나 ASCII 아님", "required": true, "verification": ["a2cd6ff3803d428d95cb2b8ae1914588"]},
    {"id": "inventory", "success": "tools/gen_inventory.py --check 통과(환경 변수 표에 test_dev.bat 이 넣는 곳으로 적힘)", "failure": "인벤토리 낡음", "required": true, "verification": ["363a8981466d422eb7eddc84ecae862a"]}
  ],
  "decisions": [
    {"choice": "test_dev.bat 이 옆 폴더 ..\\MV-board\\hub_test_source\\published.json 이 있을 때만 넣는다", "why": "Jay 가 늘 쓰는 실행기 그대로 새 판을 보게. 다른 PC·폴더가 없으면 아무 일 없음. 절대경로를 박지 않는다", "alternative": "PC 사용자 환경 변수로 영구 설정", "revisit": "MV Board 가 NAS 에 공개되면(그때는 이 줄을 빼도 된다)"},
    {"choice": "호출자가 MVHUB_MVBOARD_SOURCE 를 넣었으면 그 값을 쓴다", "why": "격리 시험이 다른 원본을 쓸 수 있게", "alternative": "늘 덮어쓰기", "revisit": "없음"},
    {"choice": "PC 사용자 환경 변수는 쓰지 않는다", "why": "설치본 MV Hub(Desktop\\MV-hub-S)까지 NAS 대신 시험 폴더를 보게 된다", "alternative": "setx", "revisit": "없음"}
  ],
  "evidence": {"target": {"kind": "worktree"}}
}
```

## 검증

- test_dev.bat 의 새 세 줄만 떼어 돌렸다(시험 기록 `a2cd6ff3`). 아무것도 안 넣고 켜면 `MVHUB_MVBOARD_SOURCE = D:\ClaudeCode\MV-board\hub_test_source`(정규 절대경로, `..` 없음)이다. 호출자가 값을 넣었으면 그 값이 그대로 남는다. 임시 변수는 지워진다. 파일은 ASCII 그대로다.
- 인벤토리를 다시 만들었고(`env_vars.md` 한 줄: 넣는 곳 = test_dev.bat) `--check` 통과(`363a8981`).
- 진짜 test_dev 를 다시 켜서 보는 확인은 Jay 가 한다(켜진 test_dev 를 바꾸지 않으려고).

## 남은 것

- MV Board 가 NAS 에 공개되면 이 줄은 필요 없어진다(남겨 둬도 옆 폴더가 없으면 아무 일 없음).
