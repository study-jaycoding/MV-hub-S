"""이 PC의 Codex 활성화 — 표식, 실행/상태 잠금, MV 도구 없는 연결 점검."""
from __future__ import annotations

import json
import os
import secrets
import sys
import threading
import time
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path
from typing import NamedTuple

from .. import config
from . import agent_chat_codex_probe as probe
from . import agent_chat_install as install
from . import agent_chat_process as process
from .agent_chat_parse import CodexParser
from .agent_chat_process import (
    CODEX_POLICY,
    codex_state_path as _path,
    read_codex_state as _read,
    codex_marker as marker,
    codex_target_matches as target_matches,
)

PROBE_TIMEOUT = 120.0
REAP_RETRY_SECONDS = 5.0
PLAN_TIMEOUT = 15.0
DISABLED = "설정에서 [연결]을 눌러 켜요"
# 공식 app-server 의 PlanType(codex-rs/protocol/src/account.rs) 중 알려진 유료 종류만 이름으로 — 그 밖은 표시하지 않는다.
PLAN_NAMES = {"go": "Go", "plus": "Plus", "pro": "Pro", "prolite": "Pro Lite", "promax": "Pro Max",
              "team": "Team", "business": "Business", "enterprise": "Enterprise", "edu": "Edu"}


CodexError = probe.ProbeError
RECONNECT_HINT = " · 설정에서 다시 연결하면 다시 확인해요"


class ReapError(CodexError):
    pass


class Busy(CodexError):
    pass


def _write(name: str, value: dict) -> None:
    target = _path(name)
    target.parent.mkdir(parents=True, exist_ok=True)
    temporary = target.with_name(f".{name}.{secrets.token_hex(16)}.tmp")
    try:
        temporary.write_text(json.dumps(value), encoding="utf-8")
        os.replace(temporary, target)
    finally:
        temporary.unlink(missing_ok=True)


@contextmanager
def _lock(name: str, *, wait: bool = False):
    config.AGENT_CHAT_DIR.mkdir(parents=True, exist_ok=True)
    with _path(name).open("a+b") as stream:
        stream.seek(0, 2)
        if not stream.tell():
            stream.write(b"0")
            stream.flush()
        stream.seek(0)
        try:
            if os.name == "nt":
                import msvcrt
                msvcrt.locking(stream.fileno(), msvcrt.LK_LOCK if wait else msvcrt.LK_NBLCK, 1)
            else:
                import fcntl
                fcntl.flock(stream.fileno(), fcntl.LOCK_EX | (0 if wait else fcntl.LOCK_NB))
        except OSError as exc:
            raise Busy("잠시 뒤 다시 해 주세요" if wait else "확인하는 중이에요") from exc
        try:
            yield
        finally:
            stream.seek(0)
            if os.name == "nt":
                msvcrt.locking(stream.fileno(), msvcrt.LK_UNLCK, 1)
            else:
                fcntl.flock(stream.fileno(), fcntl.LOCK_UN)


def work_problem() -> str | None:
    try:
        work = _path("work").resolve()
        if any((work / name).exists() for name in ("AGENTS.md", "AGENTS.override.md", ".codex")) or any(
                (parent / ".git").exists() for parent in (work, *work.parents)):
            return "작업 폴더에 다른 지침 파일이 있어요"
    except OSError:
        return "작업 폴더를 확인하지 못했어요"
    return None


def state(prefix: list[str] | None, *, version: str | None = None) -> dict:
    saved = marker()
    result = {"enabled": False, "version": saved["version"] if saved else "", "reason": None}
    if not prefix:
        result["reason"] = "이 PC 에 설치되어 있지 않습니다"
    elif saved is None:
        result["reason"] = DISABLED
    else:
        if version is None:
            version = process.cli_version(prefix)
        result["version"] = version
        # 표식은 이 PC의 사용 의사다. 조합별 점검은 첫 차례를 맡은 실행 스레드에서 한다.
        result["enabled"] = True
        if not version:
            result["reason"] = "판을 확인하지 못했습니다"
        elif not process.codex_supported(version):
            result["reason"] = f"Codex {process.CODEX_MIN_VERSION} 이상이 필요해요"
        else:
            result["reason"] = work_problem() or process.auth_problem(prefix)
    return result


def start_chain(chain_id: str) -> None:
    """부르는 쪽이 codex_enabled.lock 을 쥔 상태에서만 쓴다."""
    _write("codex_chain.json", {"id": chain_id, "cancelled": False})


def check_chain(chain_id: str | None) -> None:
    if chain_id is not None and _read("codex_chain.json") != {"id": chain_id, "cancelled": False}:
        raise CodexError("연결이 취소됐어요")


def plan_name(prefix: list[str]) -> str | None:
    """구독 종류 표시 이름 — 공식 app-server 의 account/read 만 읽는다(로그인 파일은 열지 않는다, 설계 3-4).
    실패·무료·모르는 값은 None — 요금제 표시만 빠지고 사용 가능 판정은 그대로다."""
    request = "".join(json.dumps(message) + "\n" for message in (
        {"id": 1, "method": "initialize", "params": {"clientInfo": {"name": "mvhub-plan", "version": "1"}}},
        {"method": "initialized"},
        {"id": 2, "method": "account/read", "params": {}},
    )).encode("utf-8")
    try:
        job = process.JobProcess()
    except (OSError, RuntimeError):
        return None
    timer = threading.Timer(PLAN_TIMEOUT, job.terminate)
    timer.daemon = True
    plan = None
    try:
        timer.start()
        work = _path("plan-probe")  # Codex 작업 폴더(work)와 따로 — 검사가 보는 폴더를 더럽히지 않게
        work.mkdir(parents=True, exist_ok=True)
        job.start([*prefix, "app-server"], work, process.child_env())
        # stdin 을 닫으면 app-server 가 응답 전에 끝난다(2026-11-16 실측) — 응답을 받을 때까지 열어 둔다.
        job.proc.stdin.write(request)
        job.proc.stdin.flush()
        for raw in job.lines():
            try:
                message = json.loads(raw)
            except ValueError:
                continue
            if isinstance(message, dict) and message.get("id") == 2:
                result = message.get("result")
                account = result.get("account") if isinstance(result, dict) else None
                if isinstance(account, dict) and account.get("type") == "chatgpt":
                    plan = PLAN_NAMES.get(str(account.get("planType") or "").lower())
                break
    except Exception:  # noqa: BLE001 — 표시용 조회라 어떤 실패도 요금제 표시만 뺀다
        plan = None
    finally:
        timer.cancel()
        if not job.reap():
            job.reap()  # 못 거두면 한 번 더 — Job 은 닫힐 때 남은 자식을 함께 끈다
    return plan


def _run_job(command, work, env, prompt, capture=False, stopped=lambda: False):
    job = process.JobProcess()
    expired, finished = threading.Event(), threading.Event()

    def watch():
        deadline = time.monotonic() + PROBE_TIMEOUT
        while not finished.wait(min(0.25, max(0, deadline - time.monotonic()))):
            if time.monotonic() >= deadline:
                expired.set()
            if expired.is_set() or stopped():
                job.terminate()
                return

    watcher = threading.Thread(target=watch, daemon=True)
    parser, thread, completed, turns, calls = CodexParser(), None, False, 0, 0
    turn_id = None
    try:
        watcher.start()
        job.start(command, work, env)
        if expired.is_set() or stopped():
            job.terminate()
        else:
            job.feed(prompt.encode("utf-8"))
        for raw in job.lines():
            if stopped():
                raise CodexError("연결이 취소됐어요")
            if capture:
                # 의도한 HTTP 400은 허용해도 모델 없는 단계에서 도구 실행은 허용하지 않는다.
                if any(event["kind"] in ("tool", "violation") for event in parser.feed(raw)):
                    raise probe.IsolationFailure("연결 점검에서 허용하지 않은 동작이 나왔어요")
                continue
            record = probe._loads(raw)
            if not isinstance(record, dict):
                raise probe.IsolationFailure("점검 사건을 읽지 못했어요")
            if record.get("type") == "turn.started":
                if not thread or turns:
                    raise probe.IsolationFailure("점검 차례 완료를 확인하지 못했어요")
                turns += 1
            if "turn_id" in record:
                if turn_id is not None and turn_id != record["turn_id"]:
                    raise probe.IsolationFailure("점검 차례 완료를 확인하지 못했어요")
                turn_id = record["turn_id"]
            for event in parser.feed(raw):
                if event["kind"] == "violation" or (event["kind"] == "tool" and event["name"] != "check_connection"):
                    raise probe.IsolationFailure("연결 점검에서 허용하지 않은 동작이 나왔어요")
                if event["kind"] == "tool":
                    if not turns or completed:
                        raise probe.IsolationFailure("점검 차례 완료를 확인하지 못했어요")
                    if event["status"] == "failed":
                        raise CodexError("연결 점검을 통과하지 못했어요")
                    calls += event["status"] == "done"
                if event["kind"] == "session":
                    if thread is not None:
                        raise probe.IsolationFailure("점검 세션이 둘 이상이에요")
                    thread = event["cli_session_id"]
                if event["kind"] == "result":
                    if completed:
                        raise probe.IsolationFailure("점검 차례 완료를 확인하지 못했어요")
                    if not event["ok"]:
                        raise CodexError("연결 점검을 통과하지 못했어요")
                    completed = True
    finally:
        finished.set()
        if watcher.ident is not None:
            watcher.join()
        if not job.reap():
            while True:
                time.sleep(REAP_RETRY_SECONDS)
                if job.reap():
                    break
            raise ReapError("연결 점검의 실행 묶음을 회수하지 못했어요")
    if expired.is_set():
        raise CodexError("연결 점검 시간이 초과됐어요")
    if stopped():
        raise CodexError("연결이 취소됐어요")
    if completed and (turns != 1 or calls != 1 or not thread):
        raise probe.IsolationFailure("점검 차례 완료를 확인하지 못했어요")
    if not capture and not completed:
        raise CodexError("점검 차례 완료를 확인하지 못했어요")
    return thread, turn_id


def _probe(prefix, model, work, snapshot, flags, version, check_current, stopped):
    nonce = secrets.token_hex(32)
    entry = {"command": sys.executable, "args": ["-I", str(Path(__file__).with_name("agent_chat_probe_mcp.py")), nonce]}
    command = process.build_command("codex", prefix, model=model, effort="low", resume=None, mcp_entry=entry,
                                    mcp_file=work / "probe-mcp.json", work=work, catalog=snapshot.path, flags=flags)
    snapshot.verify()
    probe.capture(command, model, lambda args, env: _run_job(args, work, env, "hello", True, stopped))
    check_current()
    thread, turn_id = _run_job(command, work, process.child_env(), probe.PROMPT, stopped=stopped)
    probe.check_rollout(thread, model, nonce, version, turn_id)


def _account_stamp():
    path = install.codex_home() / "auth.json"
    try:
        stat = path.stat()
        return str(path), stat.st_size, stat.st_mtime_ns
    except FileNotFoundError:
        return str(path), None


class Checked(NamedTuple):
    prefix: list[str]
    snapshot: probe.Catalog
    flags: tuple[str, ...]
    identity: str
    version: str
    account: tuple
    selection: process.CodexSelection


def enable(model: str | None, still_current=lambda: None, chain_id: str | None = None, *,
           automatic=False, checking=lambda: None, stopped=lambda: False, selection=None) -> Checked:
    """명시적 연결과 첫 차례가 같은 실행 잠금·취소 표식을 쓴다. 끄면 자동 점검으로 되살릴 수 없다."""
    with _lock("codex_probe.lock"):
        token = secrets.token_hex(32)
        with _lock("codex_enabled.lock", wait=True):
            check_chain(chain_id)
            saved = marker()
            if automatic and not saved:
                raise CodexError(DISABLED)
            chain = _read("codex_chain.json")
            _write("codex_pending.json", {"token": token, "at": datetime.now(timezone.utc).isoformat()})
        try:
            selection = process.select_codex(selection)
            if not selection:
                raise CodexError("이 PC 에 설치되어 있지 않습니다")
            prefix, version = selection.prefix, selection.version
            if not process.codex_supported(version):
                raise CodexError(f"Codex {process.CODEX_MIN_VERSION} 이상이 필요해요")
            problem = process.auth_problem(prefix) or work_problem()
            if problem:
                raise CodexError(problem)
            work = _path("work")
            work.mkdir(parents=True, exist_ok=True)
            account = _account_stamp()
            snapshot = probe.catalog()
            model = model or snapshot.menu[0]["id"]
            identity = probe.fingerprint(prefix, version, CODEX_POLICY)
            key = probe.combination(identity, model, snapshot)
            checks = (saved or {}).get("checks")
            if not isinstance(checks, dict) or saved["policy"] != CODEX_POLICY:
                checks = {}
            cached = automatic and key in checks
            if cached and checks[key] is not True:
                raise CodexError(str(checks[key]) + RECONNECT_HINT)
            if automatic and not cached and len(prefix) > 1:
                # node를 지문에 넣기 전의 실패도 명시적 재연결 전까지 유지한다.
                old_identity = probe.fingerprint(prefix, version, CODEX_POLICY, legacy=True)
                old_key = probe.combination(old_identity, model, snapshot)
                if old_key in checks and checks[old_key] is not True:
                    raise CodexError(str(checks[old_key]) + RECONNECT_HINT)

            def cancelled():
                return stopped() or (_read("codex_pending.json") or {}).get("token") != token

            def current():
                still_current()
                if cancelled():
                    raise CodexError("연결 점검 중 꺼졌어요")
                if chain != _read("codex_chain.json") or account != _account_stamp():
                    raise CodexError("점검 중 계정이나 연결이 바뀌었어요")
                if probe.fingerprint(prefix, version, CODEX_POLICY) != identity:
                    raise CodexError("점검 중 Codex 실행 파일이 바뀌었어요")
                snapshot.verify()

            current()
            if not automatic and saved:
                # 설정은 첫 모델로 연결한다. 다른 모델의 실패도 풀되, 통과한 적 없는 모델은
                # 다음 차례에서 반드시 점검한다. 재점검 중 일시 실패해도 이전 성공을 쓰지 않는다.
                retained = {k: True for k, value in checks.items() if value is True and k != key}
                if retained != checks:
                    with _lock("codex_enabled.lock", wait=True):
                        current()
                        _write("codex_enabled.json", {**saved, "checks": retained})
                    checks = retained
            failure = None
            try:
                if not cached:
                    checking()
                flags = probe.feature_flags(tuple(prefix), identity)
                current()
                if not cached:
                    _probe(prefix, model, work, snapshot, flags, version, current, cancelled)
            except ReapError:
                raise
            except probe.IsolationFailure as exc:
                failure = str(exc)
            except CodexError:
                current()  # 점검 중 끈 경우에는 일반 취소보다 기존 연결 해제 사유가 우선한다.
                raise
            if not cached and probe.catalog().path != snapshot.path:
                raise CodexError("점검 중 Codex 판이나 모델 목록이 바뀌었어요")
            with _lock("codex_enabled.lock", wait=True):
                current()
                if not selection.current():
                    raise CodexError("점검 중 Codex 실행 파일이 바뀌었어요")
                if (failure is not None and saved) or (failure is None and not cached):
                    checks[key] = failure if failure is not None else True
                    _write("codex_enabled.json", {"version": version, "policy": CODEX_POLICY,
                                                  "target": process.codex_target(prefix), "checks": checks,
                                                  "at": datetime.now(timezone.utc).isoformat()})
                if failure is not None:
                    raise probe.IsolationFailure(failure + RECONNECT_HINT)
                return Checked(prefix, snapshot, flags, identity, version, account, selection)
        except (OSError, process.OutputLimit) as exc:
            raise CodexError("연결 점검을 실행하지 못했어요") from exc
        finally:
            with _lock("codex_enabled.lock", wait=True):
                if (_read("codex_pending.json") or {}).get("token") == token:
                    _path("codex_pending.json").unlink(missing_ok=True)


@contextmanager
def before_turn(checked: Checked, model, still_current, stopped):
    prefix, snapshot, _, identity, version, account, selection = checked
    with _lock("codex_enabled.lock", wait=True):
        saved = marker() or {}
        key = probe.combination(identity, model, snapshot)
        if (stopped() or saved.get("policy") != CODEX_POLICY or saved.get("checks", {}).get(key) is not True
                or account != _account_stamp() or identity != probe.fingerprint(prefix, version, CODEX_POLICY)
                or not selection.current() or work_problem()):
            raise CodexError("점검 뒤 연결 상태가 바뀌었어요")
        snapshot.verify()
        still_current()
        yield


def disable() -> None:
    with _lock("codex_enabled.lock", wait=True):
        chain = _read("codex_chain.json")
        if chain:
            _write("codex_chain.json", {"id": chain.get("id"), "cancelled": True})
        _path("codex_pending.json").unlink(missing_ok=True)
        _path("codex_enabled.json").unlink(missing_ok=True)
