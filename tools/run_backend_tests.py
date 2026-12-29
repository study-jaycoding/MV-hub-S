"""백엔드 전체 시험을 파일 묶음으로 나눠 동시에 돌린다 — 묶음마다 pytest 프로세스와 임시 폴더가 따로다.

    python tools/run_backend_tests.py [--lanes 줄 수] [--report 새파일.json]

따로 수집한 시험 이름과 끝난 이름이 하나씩 짝이 맞고, 모든 프로세스가 정상으로 끝나야 통과다(종료 코드 0, 아니면 1).
실패를 다시 돌려 통과로 만들지 않는다. 앞 시험이 뒤 시험에 주는 영향은 backend/tests/conftest.py 의 뒷정리 검사가 본다.
"""
from __future__ import annotations

import argparse
import json
import os
import shutil
import stat
import subprocess
import sys
import tempfile
import threading
import time
from collections import Counter
from pathlib import Path

REPO = Path(__file__).resolve().parents[1]
# 짧은 시간 제한이 있거나 프로세스·창을 다루는 시험 — 나머지가 끝난 뒤 한 파일씩 돌린다(2026-12-27 에 함께 돌리다 둘이 실패했다)
SERIAL = ("release_update", "server_console", "windows_drag_worker", "native_generation_drag", "agent_startup_check", "realtime_ws",
          "release_update_state_gate", "server_qualification", "server_console_control", "win_job", "install_worker_contract",
          "resolve_mutation_gate", "agent_chat_runtime", "usage_dashboard_hf_net", "usage_detail_export_hf_net", "hf_org_usage_quota",
          "clean_feed_api", "telemetry_delivery", "asset_registry_schedule", "remote_realtime_wake", "run_backend_tests", "cli_windows_shim")
# 건너뛰어도 되는 시험(파일::이름, 매개변수 앞까지)과 그 까닭에 든 말. 이 밖의 건너뜀은 통과가 아니다 — 도구가 없거나 환경이 달라져 검사가 조용히 빠진 것이다
MAY_SKIP = {
    "tests/test_agent_chat_claude_app.py::test_hub_tools_rejects_links": "creation not permitted (winerror=1314)",
    "tests/test_path_safety.py::test_safe_join_resolves_symlink_and_rejects_escape": "symbolic-link creation privilege",
    "tests/test_path_safety.py::test_request_join_context_resolves_changed_candidate_links_each_time": "symbolic-link creation privilege",
    "tests/test_server_console.py::test_missing_tls_module_broken_links": "symlink privilege required",
    "tests/test_server_update_tools.py::test_real_verifier_install_matches_the_lock": "opt-in",
    "tests/test_usage_dashboard_hf_net.py::test_performance": "별도 반복 측정",
    "tests/test_task_due_local_date.py::DueDateLocalChild::test_due_dates_use_local_today": "자식 프로세스에서만",
    "tests/test_role_permissions.py::test_missing_card_after_other_actions_is_still_unconfirmed": "공유 전에는 보류할 수 없다",
    "tests/test_credit_plan.py::CreditPlanTests::test_topup_day_moves_the_month_boundary_everywhere": "월말",
}
LIMIT = 1800  # 묶음 하나의 시간 제한(초)
BIG = 40_000  # 이보다 큰 파일은 혼자 한 묶음(바이트)
# 부른 셸에 남아 있으면 시험이 조용히 빠지거나(PYTEST_ADDOPTS="-k …") 자식이 죽는 값
DROPPED = {"PYTEST_ADDOPTS", "PYTEST_PLUGINS", "ELECTRON_RUN_AS_NODE", "NODEFAULTCURRENTDIRECTORYINEXEPATH"}


# ── 자식: pytest 한 번 ───────────────────────────────────────────────────────
class Recorder:
    def __init__(self):
        self.collected, self.finished, self.deselected, self.skipped_files = [], [], [], []
        self.ran, self.failed, self.skipped = {}, {}, {}

    def pytest_collectreport(self, report):
        if report.skipped:  # 파일 맨 위의 importorskip — 그 파일의 시험은 양쪽 수집에서 함께 빠져 이름 대조로는 보이지 않는다
            self.skipped_files.append(report.nodeid)

    def pytest_deselected(self, items):
        self.deselected += [item.nodeid for item in items]

    def pytest_collection_finish(self, session):
        self.collected = [item.nodeid for item in session.items]

    def pytest_runtest_logreport(self, report):
        if report.when == "call":
            self.ran[report.nodeid] = True
        if report.failed:
            self.failed[report.nodeid] = True
        elif report.skipped:
            self.skipped[report.nodeid] = str(report.longrepr[-1] if isinstance(report.longrepr, tuple) else getattr(report, "wasxfail", ""))

    def pytest_runtest_logfinish(self, nodeid):
        self.finished.append(nodeid)


def child(record: str, args: list[str]) -> int:
    import pytest

    sys.path[0] = os.getcwd()  # `python -m pytest` 와 같게
    recorder = Recorder()
    code = int(pytest.main(args, plugins=[recorder]))
    Path(record).write_text(json.dumps(vars(recorder), ensure_ascii=False), encoding="utf-8")
    return code


# ── 부모 ────────────────────────────────────────────────────────────────────
def groups(tests: Path) -> tuple[list[list[str]], list[str]]:
    files = sorted(tests.rglob("test_*.py"), key=lambda p: -p.stat().st_size)
    name = {p: "tests/" + p.relative_to(tests).as_posix() for p in files}
    alone = [name[p] for p in files if p.stem.removeprefix("test_") in SERIAL]
    if len(alone) != len(SERIAL):
        raise SystemExit(f"혼자 돌릴 파일 {len(SERIAL)}개 중 {len(alone)}개만 있다 — 이름이 바뀌었으면 SERIAL 을 고친다")
    rest = [p for p in files if name[p] not in alone]
    small = [name[p] for p in rest if p.stat().st_size <= BIG]
    return [[name[p]] for p in rest if p.stat().st_size > BIG] + [small[i::40] for i in range(40) if small[i::40]], alone


SHAPE = {"collected": list, "deselected": list, "skipped_files": list, "finished": list, "ran": dict, "skipped": dict, "failed": dict}  # 묶음 기록의 모양


def whole(record) -> bool:
    """Recorder 가 끝까지 쓴 그대로인가 — 일곱 칸이 다 있고, 이름은 빈칸이 아닌 글자, 돌았다·실패했다는 True, 건너뛴 까닭은 글자."""
    return (isinstance(record, dict) and all(isinstance(record.get(key), kind) for key, kind in SHAPE.items())
            and all(isinstance(name, str) and name.strip() for key in SHAPE for name in record[key])
            and all(value is True for key in ("ran", "failed") for value in record[key].values())
            and all(isinstance(reason, str) for reason in record["skipped"].values()))


def verdict(collect: dict, runs: list[dict]) -> list[str]:
    """통과를 막는 이유. 비어 있어야 통과다."""
    why = [f"{run['name']}: 종료 코드 {run['code']}" for run in [collect, *runs] if run["code"] != 0]
    why += [f"{run['name']}: 끝까지 쓴 기록이 없다" for run in [collect, *runs] if not whole(run)]
    if not whole(collect):
        return why
    why += [f"수집 기록에 시험을 돌린 흔적이 있다: {key}" for key in ("finished", "ran", "skipped", "failed") if collect[key]]
    runs = [run for run in runs if whole(run)]
    want, got = Counter(collect["collected"]), Counter(n for run in runs for n in run["finished"])
    why += [f"실패 {n}" for run in runs for n in run["failed"]]
    why += [f"빼고 돌림 {n}" for run in [collect, *runs] for n in run["deselected"]]
    why += [f"파일째 건너뜀 {n}" for n in {n for run in [collect, *runs] for n in run["skipped_files"]}]
    why += [f"이름이 겹침 {n}" for n in want | got if max(want[n], got[n]) > 1]
    why += [f"돌지 않음 {n}" for n in want - got] + [f"수집에 없던 것 {n}" for n in got - want]
    for run in runs:  # 묶음마다 자기 기록만으로 맞아야 한다 — 다른 묶음의 기록이 빈자리를 메우지 못하게
        if not run["finished"] or Counter(run["collected"]) != Counter(run["finished"]):
            why.append(f"{run['name']}: 불러온 시험과 끝난 시험이 다르거나 하나도 없다")
        why += [f"{run['name']}: 끝난 시험에 없는 이름 {n}" for n in {*run["ran"], *run["skipped"], *run["failed"]} - {*run["finished"]}]
        why += [f"본문이 돌지 않음 {n}" for n in run["finished"] if run["ran"].get(n) is not True and n not in run["skipped"] and n not in run["failed"]]
        why += [f"허락하지 않은 건너뜀 {n} — {r[:160]}" for n, r in run["skipped"].items() if n.split("[")[0] not in MAY_SKIP or MAY_SKIP[n.split("[")[0]] not in r]
    return why if want else [*why, "수집한 시험이 없다"]


MARK = "MVHUB_SPLIT_RUN"  # 묶음마다 다른 값을 환경에 넣는다 — 중간 부모가 먼저 끝난 손자도 이것으로 알아본다


def stop_tree(proc: subprocess.Popen, mark: str) -> None:
    """시간을 넘긴 묶음 — 우리가 띄운 프로세스와 그 자손만 끈다."""
    import psutil

    def ours(item) -> bool:
        try:
            return item.environ().get(MARK) == mark
        except (psutil.Error, OSError):  # 남의 프로세스는 환경을 읽지 못한다
            return False

    try:
        tree = psutil.Process(proc.pid).children(recursive=True)
    except psutil.NoSuchProcess:
        tree = []
    tree += [item for item in psutil.process_iter() if item.pid != proc.pid and ours(item)]
    proc.kill()
    for item in tree:
        try:
            item.kill()
        except psutil.NoSuchProcess:
            pass
    proc.wait()


def own_everything():
    """이 프로세스와 앞으로 띄울 모든 자손을 Job 하나에 넣는다 — 중단되거나 강제로 꺼져도 손자까지 OS 가 끝낸다. 손잡이를 돌려준다."""
    if os.name != "nt":
        return None
    import importlib.util

    spec = importlib.util.spec_from_file_location("win_job", Path(__file__).resolve().parents[1] / "backend/app/services/win_job.py")
    win_job = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(win_job)
    del win_job.ProcessJob.__del__  # 파이썬이 끝나는 도중에 손잡이가 닫히면 우리도 종료 코드 0 으로 꺼진다 — OS 가 닫게 둔다
    job = win_job.ProcessJob()
    job.adopt_suspended(os.getpid())  # 멈춰 있지 않은 자신을 푸는 것은 아무 일도 하지 않는다
    return job


def remove(folder: Path) -> None:
    """이번에 만든 임시 폴더를 지운다. 연결점은 링크만 끊는다(shutil.rmtree, Python 3.8+)."""
    def again(func, path, _exc):
        try:
            os.chmod(path, stat.S_IWRITE)  # git 이 만든 파일은 읽기 전용이다
            func(path)
        except OSError:
            pass

    shutil.rmtree(folder, onerror=again)
    if folder.exists():
        print(f"[주의] 임시 폴더를 다 지우지 못했다: {folder}", flush=True)


def main(argv: list[str] | None = None) -> int:
    sys.stdout.reconfigure(encoding="utf-8")
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--lanes", type=int, default=max(1, min(12, (os.cpu_count() or 1) // 4)), choices=range(1, 33), metavar="1~32")
    ap.add_argument("--report", type=Path, help="결과를 적을 새 파일(있는 파일은 덮어쓰지 않는다)")
    args = ap.parse_args(argv)
    if args.report and args.report.exists():
        ap.error(f"이미 있는 파일이다: {args.report}")
    backend, started, lock, runs = REPO / "backend", time.monotonic(), threading.Lock(), []
    shared, alone = groups(backend / "tests")
    env = {k: v for k, v in os.environ.items() if k.upper() not in DROPPED}
    env.update(CONTENT_HUB_NO_PROXY="1", PYTHONIOENCODING="utf-8")
    root = Path(tempfile.gettempdir()) / "mvhub-t"
    root.mkdir(exist_ok=True)
    work = Path(tempfile.mkdtemp(prefix="split-", dir=root))
    print(f"묶음 {len(shared)} · 혼자 {len(alone)} · {args.lanes}줄 · 기록 {work}", flush=True)

    def run(name: str, options: list[str]) -> dict:
        record, begun = work / f"{name}.json", time.monotonic()
        cmd = [sys.executable, str(Path(__file__).resolve()), "--child", str(record), "-q", "-p", "no:cacheprovider", "--basetemp", str(work / name), *options]
        with (work / f"{name}.log").open("wb") as log:
            proc = subprocess.Popen(cmd, cwd=backend, env={**env, MARK: str(work / name)}, stdin=subprocess.DEVNULL, stdout=log, stderr=subprocess.STDOUT)
            try:
                code = proc.wait(timeout=LIMIT)
            except subprocess.TimeoutExpired:
                stop_tree(proc, str(work / name))
                code = "시간 초과"
        try:
            saved = json.loads(record.read_text("utf-8"))
        except (OSError, ValueError):
            saved = None
        good = whole(saved)  # 없거나 쓰다 만 기록은 비워 둔다 — verdict 가 통과시키지 않는다
        result = {**(saved if good else {}), "name": name, "code": code, "seconds": round(time.monotonic() - begun, 1), "files": options}
        with lock:
            print(f"{'통과' if code == 0 and good else '실패'} {name} {result['seconds']}초 {len(result.get('finished', ()))}개", flush=True)
        if code == 0 and good:  # 실패한 묶음의 임시 파일은 원인을 볼 수 있게 남긴다
            remove(work / name) if (work / name).exists() else None
        return result

    collect = {"name": "collect", "code": "돌지 않음"}
    queue = list(enumerate(shared))

    def collector():
        collect.update(run("collect", ["--collect-only", "tests"]))

    def lane():
        while True:
            with lock:
                if not queue:
                    return
                n, files = queue.pop(0)
            runs.append(run(f"g{n:03d}", files))

    threads = [threading.Thread(target=collector), *(threading.Thread(target=lane) for _ in range(args.lanes))]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join()
    runs += [run(f"s{n:03d}", [file]) for n, file in enumerate(alone)]
    if len(runs) != len(shared) + len(alone):
        collect["code"] = f"묶음 {len(shared) + len(alone)}개 중 {len(runs)}개만 끝남"

    why, skipped = verdict(collect, runs), {n: r for run in runs for n, r in run.get("skipped", {}).items()}
    result = {"passed": not why, "minutes": round((time.monotonic() - started) / 60, 1), "collected": len(collect.get("collected", ())),
              "finished": sum(len(r.get("finished", ())) for r in runs), "skipped": skipped, "why": why, "logs": str(work),
              "lanes": args.lanes, "python": sys.version.split()[0],
              "runs": [{k: r[k] for k in ("name", "code", "seconds", "files")} for r in runs]}
    if args.report:
        with args.report.open("x", encoding="utf-8") as out:
            json.dump(result, out, ensure_ascii=False, indent=1)
    for name, reason in sorted(skipped.items()):
        print(f"건너뜀 {name} — {reason[:160]}")
    print("\n".join(why[:80]))
    print(f"{'통과' if not why else '실패'} · 수집 {result['collected']} · 끝남 {result['finished']} · 건너뜀 {len(skipped)} · 막는 이유 {len(why)} · {result['minutes']}분")
    return 0 if not why else 1


if __name__ == "__main__":
    if sys.argv[1:2] == ["--child"]:
        sys.exit(child(sys.argv[2], sys.argv[3:]))
    JOB = own_everything()
    sys.exit(main())
