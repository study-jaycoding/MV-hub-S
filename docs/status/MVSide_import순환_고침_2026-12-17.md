---
status: active
updated: 2026-12-17
---

# MV Side 엔진 — import 순환 고침 (2026-12-17)

owner: Claude(세션 46356923) · reviewer: Codex(읽기 전용) · status: 완료(dev 커밋) · touched_paths: 아래 vibe-intent

## 무엇이 깨졌나
- dev `d78aab3f8`(MV Side 두 엔진 최신 판, [구현 계약](MVSide_엔진최신판_구현_2026-12-17.md))이 `agent_chat_process.py` 의 `CodexCommand.bind` 안에서 `from .agent_chat_codex_probe import check_length` 를 부르게 했다. 점검 모듈은 맨 위에서 `agent_chat_process` 를 부른다 → `test_architecture_boundaries.py::test_backend_internal_import_graph_has_no_cycles` 실패(함수 안 import 라 실행은 됐다).
- 다른 세션(힉스필드 자동 맞춤)이 dev `66f4f422c` 에서 먼저 찾아 알려 줌. 그 계약의 suite 시험 기록이 경계 시험을 고르지 않아(모듈 이름으로 rg) 놓쳤다.

## 고침
- 명령 길이 판정 `cmdline_fits(command)`(Windows 명령줄 32,767자 — 계산 그대로)와 오류 클래스 `ProbeError`·`IsolationFailure` 를 아래 계층 `agent_chat_process.py` 에 둔다. `bind` 는 넘으면 지금처럼 `IsolationFailure`(같은 글).
- 점검 모듈은 두 클래스를 `from .agent_chat_process import …` 로 그대로 다시 내보낸다(`probe.IsolationFailure` 가 같은 클래스 — 점검 실패 저장·연결 API 409·차례 `engine_locked` 처리 그대로). `check_length` 는 `_require(process.cmdline_fits(command), …)`.
- Codex 리뷰 1차(gpt-6.2-sol, 읽기 전용, `01a2828c`) CHANGES 중간 1 — 첫 고침은 `bind` 가 `ValueError` 를 던져 연결 점검 길(409 → 500)·차례 잠금 까닭이 바뀌었다 → 위처럼 클래스를 내려 같은 종류를 유지. 같은 리뷰 세션 재확인 **PASS**(남은 지적 없음).

```vibe-intent
{
  "schema": 1,
  "id": "mvside-import-cycle-2026-12-17",
  "root": "D:/ClaudeCode/MV-hub-S-dev",
  "owner": {"host": "claude", "session": "46356923-b93c-41d7-8cae-e4f4ac5ae43a"},
  "risk": {"level": "minor", "reason": "명령 길이 판정 함수와 오류 클래스 둘의 위치만 옮긴다 — 계산·막는 조건·점검 오류 종류(같은 클래스) 그대로, 커밋 되돌리기로 복구"},
  "goal": "agent_chat_process 가 agent_chat_codex_probe 를 부르지 않게 해 백엔드 import 순환을 없앤다. 명령 길이 판정과 점검 잠금은 그대로",
  "touched_paths": [
    "backend/app/services/agent_chat_process.py",
    "backend/app/services/agent_chat_codex_probe.py",
    "backend/tests/test_agent_chat_codex_probe.py"
  ],
  "criteria": [
    {"id": "boundaries", "success": "backend/tests/test_architecture_boundaries.py 통째 통과(import 순환 없음)", "failure": "순환·경계 위반", "required": true, "verification": ["f7bfcfaf397649aca94065310ce238db"]},
    {"id": "behavior", "success": "test_agent_chat_codex_probe·test_agent_chat_runtime·test_agent_chat_codex_unlock·test_agent_chat_parse 통과(test_features_cmdline_over_limit_locks — 너무 긴 명령은 점검이 ProbeError 로 막음 · test_bind_over_limit_is_isolation_failure — 명령 조립도 같은 IsolationFailure)", "failure": "실패", "required": true, "verification": ["4ea057bdb87643c2b769d22d0ff600b6"]}
  ],
  "decisions": [
    {"choice": "판정 함수와 오류 클래스 둘을 아래 계층(process)으로 내리고 점검이 그것을 다시 내보냄", "why": "process 는 점검보다 아래(점검이 process 를 씀) — 위를 부르지 않게. bind 는 연결 점검 길에서도 불려 IsolationFailure 종류를 지켜야 한다(Codex 리뷰 1차 중간)", "alternative": "bind 가 ValueError — 점검 실패 저장·409·잠금 까닭이 바뀜", "revisit": "없음"}
  ],
  "evidence": {"target": {"kind": "worktree"}}
}
```
