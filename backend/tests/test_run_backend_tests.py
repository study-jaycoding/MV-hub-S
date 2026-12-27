"""나눠 돌리는 전체 시험(tools/run_backend_tests.py)과 뒷정리 검사(conftest.py)가 놓치지 않는지."""
import importlib.util
import json
import os
import shutil
import subprocess
import sys
import textwrap
import time
from pathlib import Path

import pytest

BACKEND = Path(__file__).resolve().parents[1]
SPEC = importlib.util.spec_from_file_location("run_backend_tests", BACKEND.parent / "tools/run_backend_tests.py")
split = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(split)


# ── 판정 ────────────────────────────────────────────────────────────────────
def ran(name, *ids, code=0, **more):
    return {"name": name, "code": code, "collected": list(ids), "deselected": [], "skipped_files": [], "finished": list(ids), "ran": dict.fromkeys(ids, True), "skipped": {}, "failed": {}, **more}


def test_every_way_of_not_running_is_a_failure(monkeypatch):
    monkeypatch.setattr(split, "MAY_SKIP", {"b": "까닭"})
    collect = ran("collect", "a", "b", finished=[], ran={})
    assert split.verdict(collect, [ran("1", "a"), ran("2", "b")]) == []
    assert split.verdict(collect, [ran("1", "a"), ran("2", "b", ran={}, skipped={"b": "까닭"})]) == []
    assert split.verdict({**collect, "collected": ["a", "b[1]"]}, [ran("1", "a"), ran("2", "b[1]", ran={}, skipped={"b[1]": "까닭"})]) == []
    for runs in ([ran("1", "a")],  # 누락
                 [ran("1", "a", "b"), ran("2", "b")],  # 두 번
                 [ran("1", "a", "b", "c")],  # 수집에 없던 것
                 [ran("1", "a", "b", code=1)], [ran("1", "a", "b", code="시간 초과")],
                 [ran("1", "a", "b", failed={"b": True})],
                 [ran("1", "a", "b", deselected=["c"])], [ran("1", "a", "b", skipped_files=["tests/test_c.py"])],
                 [ran("1", "a", "b", ran={"a": True})],  # 본문이 돌지 않음(--setup-only)
                 [ran("1", "a", ran={}, skipped={"a": "도구 없음"}), ran("2", "b")],  # 허락하지 않은 건너뜀
                 [ran("1", "a", ran={}, skipped={"a": "도구 없음\0"}), ran("2", "b")],
                 [ran("1", "a"), ran("2", "b", ran={}, skipped={"b": "도구 없음"})],  # 허락한 시험의 다른 까닭
                 [ran("1", "a", "b"), ran("2")],  # 빈 묶음
                 [ran("1", "a", "b", ran={"a": True, "b": False})],
                 [ran("1", "a", "b"), {"name": "2", "code": 0}],  # 기록 없는 묶음
                 [ran("1", "a", "b", collected=["a", "b", "c"])],  # 그 묶음에서만 더 불러옴
                 [ran("1", "a", "b", ran={"a": True}), ran("2", ran={"b": True})],  # 다른 묶음의 기록이 메움
                 [ran("1", "a", "b", ran={"a": True, "b": True, "c": True})],  # 끝나지 않은 시험의 기록
                 [ran("1", "a", "b", finished={"a": 1, "b": 1})], [ran("1", "a", "b", collected=None)], [ran("1", "a", "b", ran=None)],  # 모양이 다른 기록
                 [ran("1", "a"), ran("2", "b", ran={}, skipped={"b": ["까닭"]})], [ran("1", "a", "b", finished=["a", 2], collected=["a", 2])],  # 글자가 아닌 까닭·이름
                 [ran("1", "a"), ran("2", "b", ran={"b": []}, skipped={"b": "까닭"})],  # 허락한 건너뜀이 틀린 값을 가림
                 []):
        assert split.verdict(collect, runs), runs
    one = {**collect, "collected": ["a"]}
    assert split.verdict(one, [ran("1", "a")]) == []
    assert split.verdict({**collect, "collected": []}, [])  # 0개
    assert split.verdict({**one, "code": 2}, [ran("1", "a")])  # 수집 오류
    assert split.verdict({**one, "collected": {"a": 1}}, [ran("1", "a")])  # 세어 보면 ["a"] 와 같다
    assert split.verdict({**collect, "collected": ["a", "a"]}, [ran("1", "a", "a")])  # 양쪽에서 겹침
    for trace in ({"finished": ["a"]}, {"ran": {"a": True}}, {"skipped": {"b": "까닭"}}, {"failed": {"a": True}}):  # 수집은 시험을 돌리지 않는다
        assert split.verdict({**one, **trace}, [ran("1", "a")]), trace
    for name in ("", " "):  # 빈 이름
        assert split.verdict({**collect, "collected": [name]}, [ran("1", name)]), repr(name)
    for key in vars(split.Recorder()):  # 칸이 하나라도 없거나 비어 있으면 쓰다 만 기록이다
        for broken in ({k: v for k, v in one.items() if k != key}, {**one, key: None}):
            assert split.verdict(broken, [ran("1", "a")]), key
        good = ran("1", "a")
        for broken in ({k: v for k, v in good.items() if k != key}, {**good, key: None}):
            assert split.verdict(one, [broken]), key


def small_repo(tmp_path, monkeypatch, **files):
    tests = tmp_path / "backend/tests"
    tests.mkdir(parents=True)
    for name, body in {"test_alone": "def test_alone(): pass", **files}.items():
        (tests / f"{name}.py").write_text(textwrap.dedent(body), encoding="utf-8")
    monkeypatch.setattr(split, "REPO", tmp_path)
    monkeypatch.setattr(split, "SERIAL", ("alone",))
    monkeypatch.setattr(split, "MAY_SKIP", {"tests/test_b.py::test_three": "까닭"})
    monkeypatch.setattr(split.tempfile, "gettempdir", lambda: str(tmp_path))
    return tmp_path / "report.json"


def test_a_real_run_counts_every_test_once(tmp_path, monkeypatch):
    # 부른 셸에 남은 -k 가 시험을 조용히 빼지 못한다
    monkeypatch.setenv("PYTEST_ADDOPTS", "-k nothing")
    report = small_repo(tmp_path, monkeypatch, test_a="def test_one(): pass\ndef test_two(tmp_path): (tmp_path / 'x').write_text('x')",
                        test_b="import pytest\n@pytest.mark.skip(reason='까닭')\ndef test_three(): pass",
                        test_c="import pytest\npytest.importorskip('no_such_module_here')\ndef test_never(): pass")
    with monkeypatch.context() as together:  # 정상 파일과 한 묶음이면 pytest 는 0 으로 끝난다 — 그래도 파일째 빠진 것은 통과가 아니다
        together.setattr(split, "groups", lambda _tests: ([["tests/test_a.py", "tests/test_b.py", "tests/test_c.py"]], ["tests/test_alone.py"]))
        assert split.main(["--lanes", "2", "--report", str(report)]) == 1
    assert json.loads(report.read_text("utf-8"))["why"] == ["파일째 건너뜀 tests/test_c.py"]
    (tmp_path / "backend/tests/test_c.py").unlink()
    report.unlink()
    assert split.main(["--lanes", "2", "--report", str(report)]) == 0
    result = json.loads(report.read_text("utf-8"))
    assert (result["collected"], result["finished"], list(result["skipped"])) == (4, 4, ["tests/test_b.py::test_three"])
    assert not [p for p in Path(result["logs"]).iterdir() if p.is_dir()]  # 통과한 묶음의 임시 폴더는 지운다
    with pytest.raises(SystemExit):
        split.main(["--report", str(report)])  # 있는 파일은 덮어쓰지 않는다


def test_a_failing_test_is_not_retried(tmp_path, monkeypatch):
    body = f"""
        from pathlib import Path
        def test_fails_first_time():
            mark = Path({str(tmp_path / 'mark')!r})
            first = not mark.exists()
            mark.write_text('x')
            assert not first
    """
    report = small_repo(tmp_path, monkeypatch, test_a=body)
    assert split.main(["--lanes", "1", "--report", str(report)]) == 1
    assert any("test_fails_first_time" in line for line in json.loads(report.read_text("utf-8"))["why"])


def test_a_renamed_serial_file_is_refused(tmp_path, monkeypatch):
    small_repo(tmp_path, monkeypatch)
    monkeypatch.setattr(split, "SERIAL", ("alone", "renamed"))
    with pytest.raises(SystemExit, match="SERIAL"):
        split.main([])


def test_a_timed_out_group_leaves_no_grandchild(tmp_path, monkeypatch):
    import psutil

    body = f"""
        import subprocess, sys, time
        from pathlib import Path
        def test_hangs():
            # 중간 부모는 바로 끝나 부모-자식 관계가 끊긴다
            middle = "import subprocess, sys; print(subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(120)'], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL).pid)"
            pid = subprocess.run([sys.executable, "-c", middle], capture_output=True, text=True).stdout
            Path({str(tmp_path / 'pid')!r}).write_text(pid)
            time.sleep(120)
    """
    report = small_repo(tmp_path, monkeypatch, test_a=body)
    monkeypatch.setattr(split, "LIMIT", 6)
    assert split.main(["--lanes", "1", "--report", str(report)]) == 1
    assert any("시간 초과" in line for line in json.loads(report.read_text("utf-8"))["why"])
    pid = int((tmp_path / "pid").read_text())
    end = time.monotonic() + 5
    while psutil.pid_exists(pid) and time.monotonic() < end:
        time.sleep(0.1)
    assert not psutil.pid_exists(pid)


def test_an_unexpected_skip_and_a_silent_exit_are_failures(tmp_path, monkeypatch):
    report = small_repo(tmp_path, monkeypatch, test_a="import pytest\ndef test_needs_tool(): pytest.skip('도구 없음')",
                        test_c="import os\ndef test_first(): pass\ndef test_dies_quietly(): os._exit(0)")
    monkeypatch.setattr(split, "groups", lambda _tests: ([["tests/test_a.py"], ["tests/test_c.py"]], ["tests/test_alone.py"]))
    assert split.main(["--lanes", "2", "--report", str(report)]) == 1
    why = "\n".join(json.loads(report.read_text("utf-8"))["why"])
    assert "허락하지 않은 건너뜀 tests/test_a.py::test_needs_tool — Skipped: 도구 없음" in why
    assert "g001: 끝까지 쓴 기록이 없다" in why and "돌지 않음 tests/test_c.py::test_dies_quietly" in why


def test_a_broken_record_still_leaves_a_report(tmp_path, monkeypatch):
    # 기록을 다 쓴 뒤에 망가뜨린다 — 판정과 보고서까지 가야 한다
    body = "import atexit, sys\nfrom pathlib import Path\ndef test_it(): atexit.register(lambda: Path(sys.argv[2]).write_text('%s'))"
    report = small_repo(tmp_path, monkeypatch, test_a=body % '{"finished": null, "skipped": null}', test_c=body % "[]")
    monkeypatch.setattr(split, "groups", lambda _tests: ([["tests/test_a.py"], ["tests/test_c.py"]], ["tests/test_alone.py"]))
    assert split.main(["--lanes", "2", "--report", str(report)]) == 1
    why = json.loads(report.read_text("utf-8"))["why"]
    assert {"g000: 끝까지 쓴 기록이 없다", "g001: 끝까지 쓴 기록이 없다"} <= {*why}


# ── 정식 게이트(tools/predeploy_gate.ps1)의 백엔드 단계 ─────────────────────────
GATE_PROBE = r"""
$ErrorActionPreference = 'Stop'
. '@TOOLS@\validation_result.ps1'
@FUNCTIONS@
$Out = @()
foreach ($C in (Get-Content cases.json -Raw -Encoding UTF8 | ConvertFrom-Json)) {
    Remove-Item split.ran, single.ran -ErrorAction SilentlyContinue
    $env:FAKE_REPORT = $C.report; $env:FAKE_CODE = $C.code; $env:FAKE_SINGLE = $C.single_code
    [Environment]::SetEnvironmentVariable('PYTEST_ADDOPTS', $C.addopts); $env:PYTEST_PLUGINS = 'no_such_plugin'
    $Run = Start-ValidationRun "$PWD\reports"
    $Report = "$PWD\reports\backend-$($Run.Data.run_id).json"
    if ($C.old) { Copy-Item -LiteralPath $C.report -Destination $Report }
    $Message = ''; $Next = $false
    try { Invoke-BackendSteps $C.root '@PYTHON@' $Report $C.single; $Next = $true } catch { $Message = "$_" }
    $Out += @{ name = $C.name; next = $Next; message = $Message; report = $Report
        split = [IO.File]::Exists("$PWD\split.ran"); single = "$(Get-Content single.ran -ErrorAction SilentlyContinue)"
        addopts = [Environment]::GetEnvironmentVariable('PYTEST_ADDOPTS'); plugins = $env:PYTEST_PLUGINS
        saved = (Get-Content $Run.Path -Raw -Encoding UTF8 | ConvertFrom-Json) }
}
Write-ValidationJson out.json $Out
"""


@pytest.mark.skipif(os.name != "nt", reason="Windows PowerShell")
def test_the_gate_trusts_only_a_complete_report_of_this_run(tmp_path):
    """게이트에서 백엔드 단계의 함수만 꺼내 가짜 도구로 부른다. PowerShell 은 한 번만 띄운다."""
    good = {"passed": True, "minutes": 27.4, "collected": 3, "finished": 3, "skipped": {"tests/test_a.py::test_b": "까닭"}, "why": [],
            "lanes": 12, "python": "3.14.3", "runs": [{"name": "g001", "code": 0}, {"name": "s001", "code": 0}]}
    bad = {"깨짐": "{", "빈 파일": "", "둘": json.dumps(good) * 2, "목록": [good], "null": None, "없음": ...,
           "개수 다름": {**good, "finished": 2}, "줄 수가 글자": {**good, "lanes": "12"}, "건너뜀이 목록": {**good, "skipped": []},
           **{f"{key} 칸 없음": {k: v for k, v in good.items() if k != key} for key in good},
           **{f"passed {v!r}": {**good, "passed": v} for v in (False, "true", 1, None)},
           **{f"why {v!r}": {**good, "why": v} for v in (["실패 a"], None, "", {}, [None])},
           **{f"개수 {v!r}": {**good, "collected": v, "finished": v} for v in (0, -1, "3", True, 3.0, None)},
           **{f"runs {v!r}": {**good, "runs": v} for v in ([], None, {"code": 0}, [None], [{"code": 0}, {"code": 1}], [{"code": "시간 초과"}], [{"code": False}], [{"name": "g"}])}}
    # 이름: (보고서, 도구의 종료 코드, 한 줄 실행을 켬, 그 종료 코드, 셸에 남은 값, 이미 있는 보고서)
    cases = {"온전": (good, 0, False, 0, None, False), "정수 분": ({**good, "minutes": 30, "skipped": {}}, 0, False, 0, None, False),
             "한 줄까지": (good, 0, True, 0, "--collect-only", False), "한 줄 실패": (good, 0, True, 5, "-k nothing", False), "남은 값 없음": (good, 0, True, 0, None, False),
             "backend 폴더 없음": (good, 0, True, 0, "-k nothing", False), "코드 3": (good, 3, True, 0, None, False), "옛 보고서": (good, 0, True, 0, None, True), **{name: (body, 0, True, 0, None, False) for name, body in bad.items()}}
    for folder in ("tools", "backend", "bodies"):
        (tmp_path / folder).mkdir()
    (tmp_path / "tools/run_backend_tests.py").write_text(textwrap.dedent("""
        import os, shutil, sys
        print("통과 g001 1.0초 3개")
        open("split.ran", "w").close()
        if os.path.exists(os.environ["FAKE_REPORT"]): shutil.copyfile(os.environ["FAKE_REPORT"], sys.argv[sys.argv.index("--report") + 1])
        sys.exit(int(os.environ["FAKE_CODE"]))"""), "utf-8")
    (tmp_path / "backend/pytest.py").write_text(textwrap.dedent("""
        import os, sys
        with open("../single.ran", "a") as out: print(*sys.argv[1:], os.environ.get("PYTEST_ADDOPTS"), os.environ.get("PYTEST_PLUGINS"), file=out)
        sys.exit(int(os.environ["FAKE_SINGLE"]))"""), "utf-8")
    shutil.copytree(tmp_path / "tools", tmp_path / "half/tools")
    rows = []
    for n, (name, (body, code, single, single_code, addopts, old)) in enumerate(cases.items()):
        report = tmp_path / f"bodies/{n}.json"
        if body is not ...:
            report.write_text(body if isinstance(body, str) else json.dumps(body, ensure_ascii=False), "utf-8")
        rows.append({"name": name, "root": str(tmp_path / "half" if name == "backend 폴더 없음" else tmp_path), "report": str(report), "code": code, "single": single, "single_code": single_code, "addopts": addopts, "old": old})
    (tmp_path / "cases.json").write_text(json.dumps(rows), "utf-8")
    tools = BACKEND.parent / "tools"
    gate = (tools / "predeploy_gate.ps1").read_text("utf-8-sig")
    functions = [gate[gate.index(start):gate.index(end)] for start, end in (
        ("function Invoke-Checked {", "function Resolve-TestPython {"), ("function Invoke-BackendTests {", "$ProjectRoot = (Resolve-Path"))]
    probe = GATE_PROBE.replace("@TOOLS@", str(tools)).replace("@PYTHON@", sys.executable).replace("@FUNCTIONS@", "\n".join(functions))
    (tmp_path / "probe.ps1").write_text(probe, "utf-8-sig")
    shell = subprocess.run(["powershell.exe", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", str(tmp_path / "probe.ps1")],
                           cwd=tmp_path, capture_output=True, timeout=120)
    assert shell.returncode == 0, shell.stderr.decode("utf-8", "replace")
    out = {row["name"]: row for row in json.loads((tmp_path / "out.json").read_text("utf-8-sig"))}
    steps = {name: [(s["name"], s["status"], s["exit_code"]) for s in row["saved"]["steps"]] for name, row in out.items()}
    split_ok, single = ("Backend tests", "passed", 0), "Backend tests (single process)"

    assert {name for name, row in out.items() if row["next"]} == {"온전", "정수 분", "한 줄까지", "남은 값 없음"} and len(out) == len(cases)
    for name in ("온전", "정수 분"):  # 한 줄 실행을 켜지 않으면 건너뛰었다고 남는다
        assert steps[name] == [split_ok, (single, "skipped", None)] and not out[name]["single"], name
    assert b"-BackendSingleProcess" in shell.stdout
    backend = out["온전"]["saved"]["backend"]
    assert backend == {"report": out["온전"]["report"], "collected": 3, "skipped": 1, "lanes": 12, "python": "3.14.3", "minutes": 27.4, "single_process": "skipped"}
    assert out["정수 분"]["saved"]["backend"]["skipped"] == 0
    for name in ("한 줄까지", "남은 값 없음"):
        assert steps[name] == [split_ok, (single, "passed", 0)] and out[name]["saved"]["backend"]["single_process"] == "passed", name
    assert steps["한 줄 실패"] == [split_ok, (single, "failed", 5)] and out["한 줄 실패"]["saved"]["backend"]["single_process"] is None
    for name in ("한 줄까지", "한 줄 실패", "남은 값 없음"):  # 셸에 남은 값이 시험을 줄이지 못한다
        assert out[name]["single"].split() == ["tests", "-q", "None", "None"], name
    assert steps["backend 폴더 없음"][1][:2] == (single, "failed") and not out["backend 폴더 없음"]["single"]
    for name in ("한 줄까지", "한 줄 실패", "남은 값 없음", "backend 폴더 없음"):  # 끝나면, 실패해도 원래대로다
        assert (out[name]["addopts"], out[name]["plugins"]) == (cases[name][4], "no_such_plugin"), name
    assert steps["코드 3"] == [("Backend tests", "failed", 3)]
    assert not out["옛 보고서"]["split"]  # 도구를 부르기도 전에 멈춘다
    for name in ("코드 3", "옛 보고서", *bad):
        assert [s[:2] for s in steps[name]] == [("Backend tests", "failed")] and not out[name]["single"], name
        assert out[name]["saved"]["backend"]["report"] == out[name]["report"] and out[name]["saved"]["backend"]["collected"] is None, name


def test_the_gate_runs_the_backend_steps_between_lint_and_frontend():
    gate = (BACKEND.parent / "tools/predeploy_gate.ps1").read_text("utf-8-sig")
    body = gate[gate.index("$ProjectRoot = (Resolve-Path"):]
    order = ['Invoke-Checked "Documentation lint"', 'Invoke-Checked "Architecture lint"', "Invoke-BackendSteps", 'Invoke-Checked "Frontend tests"', 'Invoke-Checked "Production frontend build"']
    assert [body.count(step) for step in order] == [1] * 5 and sorted(order, key=body.index) == order
    assert '"backend-$($Run.Data.run_id).json"' in body and "[switch]$BackendSingleProcess" in gate and "backend_single_process = [bool]$BackendSingleProcess" in body


def test_every_name_that_may_skip_still_exists():
    for name in split.MAY_SKIP:
        file, *_, test = name.split("::")
        assert f"def {test}(" in (BACKEND / file).read_text("utf-8"), name


@pytest.mark.skipif(os.name != "nt", reason="Windows Job")
@pytest.mark.parametrize("ending", ["kill", "exit"])
def test_nothing_outlives_the_tool_and_its_exit_code_survives(tmp_path, ending):
    """환경 표시를 지운 손자까지 — 도구가 강제로 꺼져도, 스스로 끝나도."""
    import psutil

    body = textwrap.dedent(f"""
        import importlib.util, subprocess, sys, time
        spec = importlib.util.spec_from_file_location("tool", {str(BACKEND.parent / 'tools/run_backend_tests.py')!r})
        tool = importlib.util.module_from_spec(spec); spec.loader.exec_module(tool)
        JOB = tool.own_everything()
        middle = "import subprocess, sys; print(subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(120)'], env={{'SYSTEMROOT': r'C:\\Windows'}}, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL).pid)"
        print(subprocess.run([sys.executable, "-c", middle], capture_output=True, text=True).stdout.strip(), flush=True)
        time.sleep(120) if {ending == 'kill'} else sys.exit(1)
    """)
    script = tmp_path / "tool_like.py"
    script.write_text(body, encoding="utf-8")
    proc = subprocess.Popen([sys.executable, str(script)], stdout=subprocess.PIPE, text=True)
    pid = int(proc.stdout.readline())
    if ending == "kill":
        parent = psutil.Process(proc.pid)
        for item in [*parent.children(), parent]:  # venv 의 python.exe 는 진짜 파이썬을 자식으로 띄운다
            if item.pid != pid:
                item.kill()
    code = proc.wait(timeout=30)
    end = time.monotonic() + 10
    while psutil.pid_exists(pid) and time.monotonic() < end:
        time.sleep(0.1)
    assert not psutil.pid_exists(pid)
    assert ending == "kill" or code == 1


# ── 뒷정리 검사 ──────────────────────────────────────────────────────────────
def leak_run(tmp_path, body, second="def test_next(): pass"):
    tests = tmp_path / "backend/tests"
    tests.mkdir(parents=True)
    shutil.copy2(BACKEND / "tests/conftest.py", tests)
    (tests / "test_a.py").write_text(textwrap.dedent(body), encoding="utf-8")
    (tests / "test_b.py").write_text(second, encoding="utf-8")
    env = {k: v for k, v in os.environ.items() if k not in ("PYTEST_ADDOPTS", "PYTEST_CURRENT_TEST")}
    env.update(PYTHONPATH=str(BACKEND), PYTHONIOENCODING="utf-8")
    done = subprocess.run([sys.executable, "-m", "pytest", "-q", "-p", "no:cacheprovider", "--basetemp", str(tmp_path / "t"), "tests"],
                          cwd=tests.parent, env=env, capture_output=True, text=True, encoding="utf-8", timeout=120)
    return done.returncode, done.stdout


@pytest.mark.parametrize("body,named", [
    ("import os\ndef test_first(): pass\ndef test_leaks(): os.environ['LEFT_BEHIND'] = 'secret-value'\ndef test_last(): pass", "환경 변수 LEFT_BEHIND — test_leaks"),
    ("import sys\ndef test_leaks(tmp_path): sys.path.insert(0, 'C:/elsewhere')", "sys.path ['C:/elsewhere'] — test_leaks"),
    ("import sys\ndef test_leaks(): sys.path.reverse()", "sys.path (있던 것이"),
    ("import os\ndef test_leaks(tmp_path): os.chdir(tmp_path)", "현재 폴더 — test_leaks"),
    ("import sys, types\ndef test_leaks(): sys.modules['app.config'] = types.ModuleType('app.config')", "모듈 app.config — test_leaks"),
    ("import sys, types\ndef test_leaks(): sys.modules['app.not_yet'] = types.ModuleType('app.not_yet')", "가짜 모듈 app.not_yet — test_leaks"),
    ("import sys, app.config\ndef test_leaks(): sys.modules['app.not_yet'] = app.config", "가짜 모듈 app.not_yet — test_leaks"),
    ("import app.config\nfrom unittest.mock import NonCallableMock\ndef test_leaks(): app.config.LEFT = NonCallableMock()", "남은 대역 app.config.LEFT — test_leaks"),
    ("import os\nos.environ['LEFT_BEHIND'] = 'secret-value'\ndef test_first(): pass", "환경 변수 LEFT_BEHIND — 파일을 불러올 때"),
    ("from app.services import media_types\ndef test_leaks(): media_types.AUDIO_EXTENSIONS = ()", "값 app.services.media_types.AUDIO_EXTENSIONS — test_leaks"),
    ("from app.services import media_types\ndef test_leaks(): media_types.asset_media_type = lambda *a, **k: None", "값 app.services.media_types.asset_media_type — test_leaks"),
    ("import app.config\ndef test_leaks(): app.config.EXTRA_FLAG = True", "값 app.config.EXTRA_FLAG — test_leaks"),
], ids=["env", "path", "path-order", "cwd", "module", "new-module", "module-alias", "mock", "import", "constant", "function", "new-name"])
def test_what_a_file_leaves_behind_is_named(tmp_path, body, named):
    code, out = leak_run(tmp_path, body)
    assert code == 1 and named in out, out
    assert "1 error" in out and "secret-value" not in out, out  # 다음 파일까지 번지지 않고, 값은 적지 않는다


def test_names_a_module_rebinds_by_itself_are_not_leaks(tmp_path):
    code, out = leak_run(tmp_path, """
        from app.services import cli_bridge, media_types
        def test_first_lookup(): cli_bridge._CLI_PATH = "C:/somewhere"  # 모듈이 스스로 global 로 채우는 캐시
        def test_same_value_again(): media_types.AUDIO_EXTENSIONS = tuple(list(media_types.AUDIO_EXTENSIONS))
    """)
    assert code == 0, out


def test_a_file_without_tests_is_still_checked(tmp_path):
    code, out = leak_run(tmp_path, "import os\nos.environ['LEFT_BEHIND'] = 'secret-value'")
    assert code == 1 and "1 passed" in out, out


def test_old_media_folder_of_the_user_is_never_moved(tmp_path):
    # app.main 은 새 자리에 media 가 없으면 옛 backend/media 를 옮긴다 — 시험에서는 그 자리가 끝날 때 지워지는 임시 폴더다
    code, out = leak_run(tmp_path, """
        import os
        from app import config
        def test_media_exists_before_the_app(tmp_path, monkeypatch):
            old = tmp_path / "media"
            old.mkdir()
            monkeypatch.setattr(config, "_LEGACY_MEDIA_DIR", old)
            config.migrate_storage_layout()
            assert old.exists() and "CONTENT_HUB_MEDIA" not in os.environ
    """)
    assert code == 0, out


def test_state_kept_on_purpose_by_a_module_fixture_is_not_a_leak(tmp_path):
    code, out = leak_run(tmp_path, """
        import os, sys
        import pytest

        @pytest.fixture(scope="module", autouse=True)
        def kept(tmp_path_factory):
            before = os.getcwd()
            os.environ["KEPT"] = "1"
            os.chdir(tmp_path_factory.mktemp("kept"))
            yield
            os.chdir(before)
            del os.environ["KEPT"]

        class TestInside:
            @classmethod
            def setup_class(cls): os.environ["IN_CLASS"] = "1"
            @classmethod
            def teardown_class(cls): del os.environ["IN_CLASS"]
            def test_one(self): assert os.environ["KEPT"] == os.environ["IN_CLASS"] == "1"
            def test_two(self, monkeypatch): monkeypatch.setenv("BRIEF", "1")

        def test_tool_folder_of_this_repo():
            sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "..", "tools"))
    """)
    assert code == 0, out
